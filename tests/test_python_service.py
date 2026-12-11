import json
import sqlite3
import sys
import tempfile
import unittest
from argparse import Namespace
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socket import create_connection, socket, socketpair
from threading import Event, Thread
from unittest.mock import patch

from local_artifacts import LocalArtifacts
from python_service import Worker, create_server, wait_for_lookup
from scripts import test_api


JOB = "a" * 64
FILE = f"/v1/download-jobs/{JOB}/files/video"
VIDEO = bytes(range(256)) * 1024


@contextmanager
def running(server):
    thread = Thread(target=server.serve_forever)
    with server:
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


class FakeWorker(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def handle_request(self):
        if self.path == FILE:
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Disposition", 'attachment; filename="test.mp4"')
            body = VIDEO
        else:
            self.send_response(202 if self.command == "POST" else 200)
            self.send_header("Content-Type", "application/json")
            if self.command == "POST":
                self.send_header("Location", f"/v1/download-jobs/{JOB}")
            body = json.dumps({
                "path": self.path,
                "auth": self.headers.get("Authorization"),
                "key": self.headers.get("Idempotency-Key"),
                "body": self.rfile.read(int(self.headers.get("Content-Length", 0))).decode(),
            }).encode()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = handle_request
    do_POST = handle_request


class ServiceTest(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "linux", "高编号文件描述符测试需要 Linux")
    def test_lookup_accepts_a_worker_socket_above_select_limit(self):
        from fcntl import F_DUPFD, fcntl
        from resource import RLIMIT_NOFILE, getrlimit

        if 0 <= getrlimit(RLIMIT_NOFILE)[0] <= 1024:
            self.skipTest("当前进程不能打开高编号文件描述符")
        reader, writer = socketpair()
        with reader, writer:
            with socket(fileno=fcntl(reader.fileno(), F_DUPFD, 1024)) as worker:
                writer.sendall(b"fixture")
                wait_for_lookup(worker, None)
                self.assertEqual(worker.recv(7), b"fixture")

    def test_lookup_disconnect_closes_the_pending_worker_socket(self):
        arrived, left = Event(), Event()

        class PendingWorker(BaseHTTPRequestHandler):
            def do_GET(self):
                self.connection.settimeout(3)
                arrived.set()
                if self.connection.recv(1) == b"":
                    left.set()

        with running(ThreadingHTTPServer(("127.0.0.1", 0), PendingWorker)) as port:
            with running(create_server(("127.0.0.1", 0), "front-test", Worker(port, "worker-test"))) as frontend:
                with create_connection(("127.0.0.1", frontend), timeout=3) as client:
                    client.sendall(b"GET /v1/search?q=fixture HTTP/1.0\r\nAuthorization: Bearer front-test\r\n\r\n")
                    self.assertTrue(arrived.wait(2))
                self.assertTrue(left.wait(2))

    def test_routes_use_internal_auth_and_stream_completed_video(self):
        with running(ThreadingHTTPServer(("127.0.0.1", 0), FakeWorker)) as port:
            with running(create_server(("127.0.0.1", 0), "front-test", Worker(port, "worker-test"))) as frontend:
                def request(method, path, token="front-test", body=None, extra=None):
                    connection = HTTPConnection("127.0.0.1", frontend, timeout=3)
                    try:
                        connection.request(method, path, body, {"Authorization": f"Bearer {token}", **(extra or {})})
                        with connection.getresponse() as response:
                            return response.status, response.headers, response.read()
                    finally:
                        connection.close()

                self.assertEqual(request("GET", "/v1/categories", token="worker-test")[0], 401)
                self.assertEqual(request("GET", "/internal")[0], 404)
                self.assertEqual(request("GET", "http://example.invalid/v1/categories")[0], 400)
                for route in ("/v1/health", "/v1/search?q=test&limit=100", "/v1/series?seriesId=1234567890123456789",
                              "/v1/series/metadata?seriesId=1234567890123456789",
                              "/v1/episode/metadata?seriesId=1234567890123456789&episodeId=1234567890123456790",
                              "/v1/rankings?ranking=hot-real-drama",
                              "/v1/categories?source=xifan", "/v1/category-page?category=hot-real-drama",
                              "/v1/download-jobs?limit=10&before=18", f"/v1/download-jobs/{JOB}/series?offset=10&limit=5"):
                    status, _, body = request("GET", route)
                    self.assertEqual(status, 200)
                    self.assertEqual(json.loads(body)["path"], route)
                    self.assertEqual(json.loads(body)["auth"], "Bearer worker-test")
                actions = ("continue", "retry", "pause", "resume", "cancel", "check-update", "apply-update")
                for route in ("/v1/download-jobs", "/v1/category-download-jobs", *(f"/v1/download-jobs/{JOB}/{action}" for action in actions)):
                    payload = '{"maxSeries":1}'
                    status, headers, body = request("POST", route, body=payload, extra={"Idempotency-Key": "test-key"})
                    self.assertEqual(status, 202)
                    self.assertEqual(headers["Location"], f"/v1/download-jobs/{JOB}")
                    self.assertEqual(json.loads(body)["body"], payload)
                    self.assertEqual(json.loads(body)["key"], "test-key")
                self.assertEqual(request("POST", "/v1/category-download-jobs", body="x" * 4097)[0], 413)
                ids = [str(7609630308928867352 + number) for number in range(300)]
                payload = json.dumps({"source": "hongguo", "seriesIds": ids, "outputs": ["media"]})
                self.assertEqual(request("POST", "/v1/download-jobs", body=payload)[0], 202)
                self.assertEqual(request("POST", "/v1/download-jobs", body="x" * (256 * 1024 + 1))[0], 413)
                self.assertEqual(request("POST", f"/v1/download-jobs/{JOB}/series", body="{}")[0], 404)
                status, headers, body = request("GET", FILE)
                self.assertEqual(status, 200)
                self.assertEqual(headers["Content-Type"], "video/mp4")
                self.assertEqual(headers["Content-Disposition"], 'attachment; filename="test.mp4"')
                self.assertEqual(body, VIDEO)

    def test_worker_unavailable_returns_json_502(self):
        with running(create_server(("127.0.0.1", 0), "front-test", Worker(0, "worker-test"))) as port:
            connection = HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                connection.request("GET", "/v1/categories", headers={"Authorization": "Bearer front-test"})
                with connection.getresponse() as response:
                    self.assertEqual(response.status, 502)
                    self.assertIn("error", json.load(response))
            finally:
                connection.close()

    def test_ready_artifacts_use_sqlite_and_stream_without_the_worker(self):
        sid, episode_id = "7609630308928867352", "7609630308928867353"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            database = root / "state.sqlite"
            media = root / sid / f"1_{episode_id}.mp4"
            media.parent.mkdir()
            media.write_bytes(VIDEO)
            info = media.stat()
            identity = json.dumps({"device": str(info.st_dev), "inode": str(info.st_ino), "mtimeNs": str(info.st_mtime_ns)})
            with sqlite3.connect(database) as db:
                db.execute("""CREATE TABLE artifacts (
                    source TEXT, series_id TEXT, episode_id TEXT, kind TEXT, episode_index INTEGER,
                    relative_path TEXT, size INTEGER, identity TEXT, status TEXT
                )""")
                db.execute("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           ("hongguo", sid, episode_id, "media", 1, str(media.relative_to(root)), len(VIDEO), identity, "ready"))
                db.execute("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           ("hongguo", sid, episode_id, "metadata", 1, "pending.json", 0, "{}", "deleting"))
                db.commit()
                artifacts = LocalArtifacts(database, root)
                with running(create_server(("127.0.0.1", 0), "front-test", Worker(0, "worker-test"), artifacts)) as port:
                    api = test_api.Api(f"http://127.0.0.1:{port}")
                    api.token = "front-test"
                    console = test_api.Console(api, Namespace(token_file=None))
                    downloaded = root / "saved.mp4"
                    with patch("builtins.input", side_effect=["14", sid, "15", sid, "1", episode_id, str(downloaded), "0"]), \
                            patch("builtins.print") as printed:
                        console.run()
                    result = json.loads(next(call.args[0] for call in printed.call_args_list if call.args[0].startswith("{")))
                    self.assertEqual(result["episodes"], [
                        {"index": 1, "episodeId": episode_id, "mediaReady": True, "metadataReady": False},
                    ])
                    self.assertEqual(downloaded.read_bytes(), VIDEO)
                    query = {"seriesId": sid, "episodeId": episode_id, "type": "media"}
                    with self.assertRaises(FileExistsError):
                        api.download_file("artifacts/file", downloaded, **query)
                    media.unlink()
                    media.symlink_to(downloaded)
                    with self.assertRaisesRegex(RuntimeError, "HTTP 404"):
                        api.download_file("artifacts/file", root / "bad-copy.mp4", **query)
                    db.execute("UPDATE artifacts SET status='deleted' WHERE kind='media'")
                    db.commit()
                    self.assertEqual(api.get("artifacts", source="hongguo", seriesId=sid)["episodes"], [])


class MetadataConsoleTest(unittest.TestCase):
    def test_menu_preview_uses_the_supplied_id_without_an_api_request(self):
        series_id = "7609630308928867352"
        with patch("sys.argv", ["test_api.py", "--url", "http://127.0.0.1:1"]), \
                patch("builtins.input", side_effect=["10", series_id, "p", "0"]), \
                patch("builtins.print"), \
                patch.object(test_api.Api, "request") as request, \
                patch.object(test_api, "metadata_runtime", return_value=("node", {})), \
                patch.object(test_api.subprocess, "run", return_value=Namespace(returncode=0)) as run:
            self.assertEqual(test_api.main(), 0)
        request.assert_not_called()
        command = run.call_args[0][0]
        self.assertEqual(command[0], "node")
        self.assertTrue(command[1].endswith("refresh-metadata.js"))
        self.assertEqual(command[2:], [f"--series-id={series_id}", "--dry-run"])

    def test_menu_can_refresh_a_selected_series_without_loading_a_token(self):
        api = test_api.Api("http://127.0.0.1:8080")
        options = Namespace(token_file=None)
        console = test_api.Console(api, options)
        console.selected_series_id = "7609630308928867352"
        with patch("builtins.input", side_effect=["10", "s", "", "0"]), \
                patch("builtins.print"), \
                patch.object(test_api, "read_api_token") as token, \
                patch.object(test_api, "refresh_metadata", return_value=0) as refresh:
            console.run()
        token.assert_not_called()
        refresh.assert_called_once_with(console.selected_series_id, options, preview=False)

    def test_cancel_returns_to_menu_without_refreshing(self):
        console = test_api.Console(test_api.Api("http://127.0.0.1:8080"), Namespace(token_file=None))
        with patch("builtins.input", side_effect=["10", "7609630308928867352", "q", "0"]), \
                patch("builtins.print"), patch.object(test_api, "refresh_metadata") as refresh:
            console.run()
        refresh.assert_not_called()
