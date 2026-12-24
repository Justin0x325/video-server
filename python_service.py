# SPDX-License-Identifier: GPL-3.0-only
import hmac
import json
import logging
import os
import re
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from selectors import DefaultSelector, EVENT_READ
from socket import MSG_PEEK
from time import monotonic
from urllib.parse import urlsplit

from local_artifacts import ArtifactError, LocalArtifacts, read_query


LOGGER = logging.getLogger(__name__)
ARTIFACT_ROUTES = {"/v1/artifacts", "/v1/artifacts/file"}
LOOKUP_ROUTES = {"/v1/search", "/v1/categories", "/v1/rankings", "/v1/series", "/v1/episode"}
READ_ROUTES = LOOKUP_ROUTES | {"/v1/health", "/v1/download-jobs"}
SUBMIT_ROUTES = {"/v1/download-jobs", "/v1/update-jobs"}
JOB_ROUTE = re.compile(r"/v1/download-jobs/(?:[a-f0-9-]{36}|[a-f0-9]{64})")
ERROR_CODES = {400: "INVALID_REQUEST", 401: "UNAUTHORIZED", 404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED",
               413: "REQUEST_TOO_LARGE", 502: "WORKER_UNAVAILABLE", 503: "ARTIFACTS_UNAVAILABLE"}
RESPONSE_HEADERS = ("Content-Type", "Content-Length", "Content-Disposition", "Cache-Control", "Location", "Retry-After")
MAX_DOWNLOAD_BODY = 256 * 1024
WORKER_TIMEOUT = 45


class ClientDisconnected(Exception):
    pass


def wait_for_lookup(worker_socket, client_socket):
    deadline = monotonic() + WORKER_TIMEOUT
    with DefaultSelector() as selector:
        selector.register(worker_socket, EVENT_READ)
        if client_socket is not None:
            selector.register(client_socket, EVENT_READ)
        while True:
            ready = {key.fileobj for key, _ in selector.select(max(0, deadline - monotonic()))}
            if not ready:
                raise TimeoutError("Worker response timed out")
            if client_socket in ready:
                try:
                    if not client_socket.recv(1, MSG_PEEK):
                        raise ClientDisconnected
                except ConnectionError as error:
                    raise ClientDisconnected from error
                selector.unregister(client_socket)
            if worker_socket in ready:
                return


@dataclass(frozen=True)
class Worker:
    port: int
    token: str

    @contextmanager
    def request(self, method, route, body=None, headers=None, client_socket=None):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=WORKER_TIMEOUT)
        try:
            connection.request(method, route, body, {**(headers or {}), "Authorization": f"Bearer {self.token}"})
            if client_socket is not None:
                wait_for_lookup(connection.sock, client_socket)
            with connection.getresponse() as response:
                yield response
        finally:
            connection.close()


class ServiceError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def create_server(bind, token, worker, artifacts=None):
    expected = f"Bearer {token}".encode("ascii")

    class Handler(BaseHTTPRequestHandler):
        def respond_artifact(self, url):
            if artifacts is None:
                raise ServiceError(503, "成品台账暂不可用")
            if url.path == "/v1/artifacts":
                body = json.dumps(artifacts.list(url.query), ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            with artifacts.file(url.query) as (stream, size, content_type):
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "private, no-store")
                self.end_headers()
                try:
                    while chunk := stream.read(64 * 1024):
                        self.wfile.write(chunk)
                except OSError as error:
                    self.log_failure(url, 200, "stream_interrupted", error)
                    self.close_connection = True

        def log_failure(self, url, status, reason, error=None):
            path = url.path if url else ""
            route = path if path in READ_ROUTES | SUBMIT_ROUTES | ARTIFACT_ROUTES else "unknown"
            if JOB_ROUTE.fullmatch(path):
                route = "/v1/download-jobs/{batchId}"
            event = {"time": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                     "method": getattr(self, "command", None), "route": route,
                     "status": status, "reason": reason}
            if error is not None:
                event["error"] = type(error).__name__
            if route in ARTIFACT_ROUTES and status != 400:
                try:
                    fields = read_query(url.query)
                except (ValueError, ArtifactError):
                    fields = {}
                for key in ("source", "seriesId", "episodeId", "type"):
                    if re.fullmatch(r"[A-Za-z0-9_:-]{1,610}", fields.get(key, "")):
                        event[key] = fields[key]
            LOGGER.warning(json.dumps(event, ensure_ascii=False))


        def setup(self):
            self.request.settimeout(45)
            super().setup()

        def log_message(self, _format, *_args):
            pass

        def send_json(self, status, message):
            body = json.dumps({"code": ERROR_CODES[status], "message": message}, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            if status == 401:
                self.send_header("WWW-Authenticate", "Bearer")
            self.end_headers()
            self.wfile.write(body)

        def read_body(self, limit):
            lengths = self.headers.get_all("Content-Length", [])
            if self.headers.get("Transfer-Encoding") or len(lengths) > 1:
                raise ServiceError(400, "请求体长度无效")
            length = lengths[0] if lengths else "0"
            if not re.fullmatch(r"[0-9]+", length):
                raise ServiceError(400, "请求体长度无效")
            length = length.lstrip("0") or "0"
            if len(length) > len(str(limit)) or int(length) > limit:
                raise ServiceError(413, "请求体过大")
            body = self.rfile.read(int(length))
            if len(body) != int(length):
                raise ServiceError(400, "请求体不完整")
            return body

        def forward(self):
            url = None
            started = False
            try:
                received = self.headers.get("Authorization", "").encode("latin-1")
                if not hmac.compare_digest(expected, received):
                    raise ServiceError(401, "服务鉴权失败")
                url = urlsplit(self.path)
                if url.scheme or url.netloc or url.fragment or not url.path.startswith("/"):
                    raise ServiceError(400, "请求路径无效")
                if self.command == "GET" and url.path in ARTIFACT_ROUTES:
                    return self.respond_artifact(url)
                if self.command == "GET":
                    allowed = url.path in READ_ROUTES or JOB_ROUTE.fullmatch(url.path)
                else:
                    allowed = url.path in SUBMIT_ROUTES
                if not allowed:
                    raise ServiceError(404, "接口不存在")
                body = self.read_body(MAX_DOWNLOAD_BODY) if self.command == "POST" else None
                headers = {name: self.headers[name] for name in ("Content-Type", "Idempotency-Key") if name in self.headers}
                client_socket = self.connection if self.command == "GET" and url.path in LOOKUP_ROUTES else None
                request = worker.request(self.command, self.path, body, headers, client_socket)
                with request as response:
                    if response.status == 401:
                        raise ServiceError(502, "下载进程鉴权失败")
                    if response.status >= 400:
                        self.log_failure(url, response.status, "worker_response")
                    self.send_response(response.status)
                    for name in RESPONSE_HEADERS:
                        value = response.getheader(name)
                        if value is not None:
                            self.send_header(name, value)
                    started = True
                    self.end_headers()
                    while chunk := response.read1(64 * 1024):
                        self.wfile.write(chunk)
            except ClientDisconnected:
                self.log_failure(url, None, "client_disconnected")
                self.close_connection = True
            except (ServiceError, ArtifactError) as error:
                self.log_failure(url, error.status, getattr(error, "reason", str(error)))
                self.send_json(error.status, str(error))
            except (ValueError, UnicodeError) as error:
                self.log_failure(url, None if started else 400, "invalid_request", error)
                if not started:
                    self.send_json(400, "请求格式无效")
            except (OSError, HTTPException) as error:
                self.log_failure(url, None if started else 502, "stream_interrupted" if started else "request_io_error", error)
                if not started:
                    self.send_json(502, "下载进程暂时不可用")

        def send_error(self, code, message=None, explain=None):
            self.send_json(405 if code == 501 else 400, "不支持的请求方法" if code == 501 else "请求格式无效")

        do_GET = forward
        do_POST = forward

    return ThreadingHTTPServer(bind, Handler)


def main():
    worker_token = os.environ.get("HG_DOWNLOAD_SERVICE_TOKEN", "")
    token = os.environ.get("HG_PYTHON_SERVICE_TOKEN", worker_token)
    if not all(re.fullmatch(r"[!-~]+", value) for value in (token, worker_token)):
        raise SystemExit("请配置有效的服务密钥")
    worker = Worker(int(os.environ.get("HG_DOWNLOAD_SERVICE_PORT", "8787")), worker_token)
    bind = (os.environ.get("HG_PYTHON_SERVICE_HOST", "127.0.0.1"), int(os.environ.get("HG_PYTHON_SERVICE_PORT", "8080")))
    data_dir = os.environ.get("HG_DOWNLOAD_SERVICE_DATA")
    output = os.environ.get("HG_DOWNLOAD_SERVICE_OUTPUT")
    artifacts = LocalArtifacts(os.path.join(data_dir, "download-state.sqlite"),
                               output or os.path.join(data_dir, "downloads")) if data_dir else None
    with create_server(bind, token, worker, artifacts) as server:
        print(f"红果 Python 服务已启动，监听 {server.server_address}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
