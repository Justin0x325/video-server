# SPDX-License-Identifier: GPL-3.0-only
import argparse
import json
import os
import tempfile
from dataclasses import dataclass
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from pathlib import Path
from time import perf_counter
from urllib.parse import quote, urlencode, urlsplit
from uuid import uuid4


TOKEN_PATH = Path(__file__).resolve().parents[1] / ".runtime" / "api-token"


def words(value):
    return value.replace(",", " ").replace("，", " ").split()


def boolean(value):
    if value.lower() not in ("true", "false"):
        raise ValueError("请输入 true 或 false。")
    return value.lower() == "true"


@dataclass(frozen=True)
class Field:
    name: str
    label: str
    parse: object = str
    required: bool = False
    choices: tuple = ()


@dataclass(frozen=True)
class Endpoint:
    name: str
    label: str
    method: str
    path: str
    fields: tuple = ()
    statuses: tuple = (200,)
    key: bool = False
    artifact: str = ""


SOURCE = Field("source", "来源", choices=("hongguo", "xifan", "hema"))
SERIES_ID = Field("seriesId", "剧目 ID", required=True)
EPISODE_ID = Field("episodeId", "分集 ID，可从整剧元数据的 episodes 取得", required=True)
METADATA_PARTS = Field("metadataParts", "分集元数据类型，可用逗号分隔", words, choices=("base", "comments", "danmaku"))
OUTPUTS = Field("outputs", "产物类型，可用逗号分隔", words, choices=("media", "metadata"))
JOB = "download-jobs/{jobId}"
ENDPOINTS = (
    Endpoint("health", "健康检查", "GET", "health"),
    Endpoint("search", "搜索剧目", "GET", "search", (Field("q", "关键词", required=True), SOURCE, Field("limit", "最多返回数 1–100"))),
    Endpoint("series", "分集目录", "GET", "series", (SERIES_ID, SOURCE)),
    Endpoint("series-metadata", "整剧元数据", "GET", "series/metadata", (SERIES_ID, SOURCE)),
    Endpoint("episode-metadata", "单集基础资料", "GET", "episode/metadata", (SERIES_ID, EPISODE_ID, SOURCE)),
    Endpoint("categories", "分类与题材", "GET", "categories", (
        SOURCE, Field("category", "红果剧种", choices=("real-drama", "comic-drama", "ai-drama")),
        Field("genre", "题材编号"), Field("page", "页号"),
    )),
    Endpoint("rankings", "红果榜单列表或单榜前 100", "GET", "rankings", (
        Field("ranking", "榜单编号，留空查列表", choices=("hot-drama", "hot-real-drama", "hot-comic-drama", "hot-ai-drama")),
    )),
    Endpoint("submit-job", "批量提交介质或元数据", "POST", "download-jobs", (
        Field("seriesIds", "剧目 ID，可用逗号分隔", words, required=True), SOURCE,
        Field("outputs", OUTPUTS.label, words, required=True, choices=OUTPUTS.choices),
        Field("quality", "清晰度，默认 auto", choices=("auto", "1080p", "720p")),
    ), (200, 202), key=True),
    Endpoint("job", "查询任务状态", "GET", JOB),
    Endpoint("job-history", "查询任务历史", "GET", "download-jobs", (
        Field("limit", "最多返回数 1–100"), Field("before", "历史游标 nextBefore"),
    )),
    Endpoint("check-update", "检查更新", "POST", JOB + "/check-update", (
        OUTPUTS, METADATA_PARTS, Field("refreshSeriesMetadata", "刷新整剧元数据", boolean), Field("refreshEpisodeMetadata", "刷新分集元数据", boolean),
    ), (200, 202)),
    Endpoint("apply-update", "执行已核对的更新", "POST", JOB + "/apply-update", (
        Field("previewId", "核对结果 ID", required=True), OUTPUTS,
    ), (200, 202)),
    Endpoint("artifacts", "查询就绪成品", "GET", "artifacts", (SERIES_ID, SOURCE)),
    Endpoint("artifact-media", "读取单集 MP4", "GET", "artifacts/file", (SERIES_ID, EPISODE_ID), artifact="media"),
    Endpoint("artifact-episode", "读取单集基础 JSON", "GET", "artifacts/file", (SERIES_ID, EPISODE_ID), artifact="episode"),
    Endpoint("artifact-series", "读取整剧 JSON", "GET", "artifacts/file", (SERIES_ID,), artifact="series"),
    Endpoint("artifact-comments", "读取单集评论 JSON", "GET", "artifacts/file", (SERIES_ID, EPISODE_ID), artifact="comments"),
    Endpoint("artifact-danmaku", "读取单集弹幕 JSON", "GET", "artifacts/file", (SERIES_ID, EPISODE_ID), artifact="danmaku"),
)
BY_NAME = {endpoint.name: endpoint for endpoint in ENDPOINTS}
BY_NUMBER = {str(index): endpoint for index, endpoint in enumerate(ENDPOINTS, 1)}


def pretty(value):
    return json.dumps(value, ensure_ascii=False, indent=2)


def show_endpoints():
    for index, endpoint in enumerate(ENDPOINTS, 1):
        print(f"{index:2}. {endpoint.label} · {endpoint.method} /v1/{endpoint.path} · {endpoint.name}")


def read_token(host, token_file):
    if token_file is None:
        token = os.environ.get("HG_PYTHON_SERVICE_TOKEN", "")
        if not token and host in ("127.0.0.1", "localhost", "::1"):
            token_file = TOKEN_PATH
    if token_file is not None:
        try:
            token = token_file.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            raise ValueError(f"无法读取 API 密钥文件 {token_file}。") from None
    if not token or any(not "!" <= char <= "~" for char in token):
        raise ValueError("请通过 --token-file 或 HG_PYTHON_SERVICE_TOKEN 提供有效 API 密钥。")
    return token


def build_target(endpoint, query, job_id):
    if "{jobId}" in endpoint.path and not job_id:
        raise ValueError("该接口需要任务 ID。")
    query = list(query)
    if endpoint.artifact and not any(name == "type" for name, _ in query):
        query.append(("type", "metadata" if endpoint.artifact in ("series", "episode") else endpoint.artifact))
    path = endpoint.path.format(jobId=quote(job_id or "", safe=""))
    return "/" + path + ("?" + urlencode(query) if query else "")


def receive_file(response, destination):
    temporary = None
    size = 0
    try:
        with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".api-", delete=False) as out:
            temporary = Path(out.name)
            for chunk in iter(lambda: response.read(65536), b""):
                size += len(chunk)
                out.write(chunk)
        check_length(response, size)
        if not size:
            raise ValueError("MP4 响应为空。")
        os.link(str(temporary), str(destination))
        return size
    finally:
        if temporary is not None:
            temporary.unlink()


def check_length(response, size):
    length = response.getheader("Content-Length")
    if length is not None and int(length) != size:
        raise ValueError(f"响应不完整，收到 {size} 字节，声明 {length} 字节。")


def json_checks(endpoint, data, query, submitted):
    def require(condition, message):
        if not condition:
            raise ValueError("响应校验失败 · " + message)

    require(isinstance(data, dict), "应返回 JSON 对象")
    params = dict(query)
    if endpoint.name == "health":
        require(data.get("worker") == "ready", "Worker 未就绪")
    elif endpoint.name in ("search", "rankings", "categories"):
        if endpoint.name == "rankings" and "ranking" not in params:
            require(isinstance(data.get("rankings"), list), "缺少榜单列表")
        elif endpoint.name == "categories" and params.get("source", "hongguo") != "hongguo" and not params.get("genre"):
            require(isinstance(data.get("categories"), list), "缺少题材列表")
        else:
            rows = data.get("results")
            require(isinstance(rows, list), "缺少 results")
            ids = [row.get("seriesId") for row in rows if isinstance(row, dict)]
            require(len(ids) == len(rows) and all(isinstance(id_, str) for id_ in ids), "剧目 ID 必须是字符串")
            if endpoint.name in ("rankings", "search"):
                require(len(ids) == len(set(ids)), "剧目 ID 重复")
                cap = 100 if endpoint.name == "rankings" else int(params.get("limit", 20))
                require(len(ids) <= cap, f"结果超过 {cap} 部")
                if endpoint.name == "rankings":
                    require(all(type(row.get("rank")) is int for row in rows), "缺少上游名次")
    elif endpoint.name in ("series", "artifacts"):
        require(data.get("seriesId") == params.get("seriesId"), "剧目 ID 不匹配")
        require(isinstance(data.get("episodes"), list), "缺少分集列表")
        flag = "seriesMetadataReady" if endpoint.name == "artifacts" else "listed"
        require(type(data.get(flag)) is (bool if endpoint.name == "artifacts" else int), f"缺少或无效的 {flag}")
        if endpoint.name == "artifacts":
            flags = ("mediaReady", "metadataReady", "commentsReady", "danmakuReady")
            require(all(isinstance(row, dict) and isinstance(row.get("episodeId"), str)
                        and all(type(row.get(key)) is bool for key in flags) and any(row[key] for key in flags)
                        for row in data["episodes"]), "分集就绪状态无效")
    elif endpoint.name == "episode-metadata":
        require(data.get("episodeId") == params.get("episodeId") and data.get("seriesId") == params.get("seriesId"), "剧目或分集 ID 不匹配")
        require(not {"comments", "danmaku"}.intersection(data), "单集基础资料包含评论或弹幕")
    elif endpoint.name == "series-metadata" or endpoint.artifact:
        kind = endpoint.artifact or "series"
        require(data.get("kind") == kind and data.get("series_id") == params.get("seriesId"), "JSON 类型或剧目 ID 不匹配")
        require(type(data.get("schema_version")) is int, "缺少 JSON 版本")
        if kind == "series":
            require(isinstance(data.get("episodes"), list), "缺少分集列表")
        else:
            require(data.get("episode_id") == params.get("episodeId"), "分集 ID 不匹配")
            if kind == "episode":
                require(isinstance(data.get("public"), dict) and not {"comments", "danmaku"}.intersection(data),
                        "基础成品应包含公开资料且不含讨论数据")
            else:
                value = data.get(kind)
                require(isinstance(value, dict) and value.get("status") == "available", "讨论成品未完成")
                if kind == "comments":
                    require(value.get("source") == "official" and value.get("stop_reason") == "source_end", "评论尚未采全")
                else:
                    require(not value.get("truncated") and value.get("stop_reason") in ("source_end", "timeline_end"), "弹幕尚未采全")
    elif endpoint.name == "job":
        require(data.get("jobId", data.get("id")) == submitted and isinstance(data.get("counts"), dict),
                "缺少任务 ID 或计数")
        if "jobId" in data:
            require(isinstance(data.get("series"), list), "缺少剧目清单")
        if "tasks" in data:
            tasks = data["tasks"]
            require(isinstance(tasks, dict) and set(tasks) == {"media", "metadata", "comments", "danmaku"}, "缺少四类批次任务")
            for kind, task in tasks.items():
                require(isinstance(task, dict) and task.get("batchId") == submitted and task.get("taskType") == kind
                        and "episodeId" not in task, "批次任务归属无效")
                counters = ("target", "completed", "failed", "partial", "pending", "running", "skipped")
                require(all(type(task.get(name)) is int and task[name] >= 0 for name in counters)
                        and sum(task[name] for name in counters[1:]) == task["target"], "批次任务进度无效")
    elif endpoint.name == "job-history":
        require(isinstance(data.get("jobs"), list) and "nextBefore" in data, "缺少任务列表或历史游标")
    elif endpoint.name == "check-update":
        require(isinstance(data.get("previewId"), str), "缺少核对结果 ID")
    else:
        require(isinstance(data.get("jobId"), str) or (endpoint.name == "apply-update" and data.get("selectedSeries") == 0),
                "缺少任务 ID")


class Client:
    def __init__(self, options):
        self.options = options
        address = options.url or os.environ.get("HG_API_URL") or "http://127.0.0.1:" + os.environ.get("HG_PYTHON_SERVICE_PORT", "8080")
        url = urlsplit(address)
        if (url.scheme not in ("http", "https") or not url.hostname or url.username is not None
                or url.query or url.fragment or url.port == 0):
            raise ValueError("API 地址须为 HTTP 或 HTTPS 基地址。")
        self.host, self.port = url.hostname, url.port
        self.connection_type = HTTPSConnection if url.scheme == "https" else HTTPConnection
        path = url.path.rstrip("/")
        self.prefix = path if path.endswith("/v1") else path + "/v1"
        self.address = f"{url.scheme}://{url.netloc}"
        self.token = None

    def send(self, endpoint, query, body=None, job_id=None, key=None, expected=None, output=None):
        target = self.prefix + build_target(endpoint, query, job_id)
        headers = {}
        if not self.options.without_token:
            if self.token is None:
                self.token = read_token(self.host, self.options.token_file)
            headers["Authorization"] = "Bearer " + self.token
        if body is not None:
            headers["Content-Type"] = "application/json"
        if key:
            headers["Idempotency-Key"] = key
        print(f"> {endpoint.method} {self.address}{target}")
        if key:
            print(f"> Idempotency-Key: {key}")
        if body is not None:
            print(body)
        started = perf_counter()
        connection = self.connection_type(self.host, self.port, timeout=self.options.timeout)
        try:
            connection.request(endpoint.method, target, None if body is None else body.encode("utf-8"), headers)
            with connection.getresponse() as response:
                return self.show_response(response, endpoint, query, job_id, expected, output, started)
        finally:
            connection.close()

    def show_response(self, response, endpoint, query, job_id, expected, output, started):
        status = response.status
        print(f"< HTTP {status} {response.reason} · {(perf_counter() - started) * 1000:.0f} ms")
        for header in ("Content-Type", "Content-Length", "Location", "Retry-After", "WWW-Authenticate"):
            value = response.getheader(header)
            if value is not None:
                print(f"< {header}: {value}")
        statuses = endpoint.statuses if expected is None else (expected,)
        kind = response.getheader("Content-Type", "").partition(";")[0].strip().lower()
        ok = status in statuses
        body = None
        if endpoint.artifact == "media" and status == 200 and kind == "video/mp4":
            if not ok:
                raise ValueError(f"HTTP 状态未达预期，预期 {expected}。")
            if output is not None:
                size = receive_file(response, output)
                print(f"已保存 {size} 字节到 {output}")
            else:
                size = 0
                for chunk in iter(lambda: response.read(65536), b""):
                    size += len(chunk)
                check_length(response, size)
                print(f"已读取 {size} 字节 MP4")
            if not size:
                raise ValueError("MP4 响应为空。")
        else:
            raw = response.read()
            check_length(response, len(raw))
            try:
                body = json.loads(raw)
            except ValueError:
                print(raw[:4096].decode("utf-8", errors="replace"))
            else:
                print(pretty(body))
            if ok and 200 <= status < 300:
                if endpoint.artifact == "media" or kind != "application/json":
                    raise ValueError("响应类型与接口契约不符。")
                json_checks(endpoint, body, query, job_id)
                if output is not None:
                    with output.open("xb") as file:
                        file.write(raw)
                    print(f"已保存 {len(raw)} 字节到 {output}")
        if not ok:
            raise ValueError("HTTP 状态未达预期，预期 " + " 或 ".join(map(str, statuses)) + "。")
        if isinstance(body, dict) and body.get("partial") is True:
            print("通过 · 上游仅返回部分结果")
        else:
            print("通过")
        return body


class Console:
    def __init__(self, client):
        self.client = client
        self.recent = {}

    def ask(self, endpoint):
        job_id = self.prompt(Field("jobId", "任务 ID", required=True), self.recent.get("jobId")) if "{jobId}" in endpoint.path else None
        values = {}
        for field in endpoint.fields:
            if field.name == "source":
                series_id = values.get("seriesId") or (values.get("seriesIds") or [""])[0]
                prefix = series_id.partition(":")[0]
                default = prefix if prefix in ("xifan", "hema") else "hongguo"
            elif field.name == "category" and endpoint.name == "categories":
                if values["source"] != "hongguo":
                    continue
                default = "real-drama"
            else:
                default = self.recent.get(field.name)
                if field.name == "episodeId" and values.get("seriesId") != self.recent.get("seriesId"):
                    default = None
                if field.name == "previewId" and job_id != self.recent.get("jobId"):
                    default = None
            value = self.prompt(field, default)
            if value is not None:
                values[field.name] = value
        query = list(values.items()) if endpoint.method == "GET" else []
        body = pretty(values) if endpoint.method == "POST" else None
        if endpoint.method == "POST" and input("发送这次 POST 请求？输入 y 确认 > ").strip().lower() != "y":
            print("已取消。")
            return
        key = (input("Idempotency-Key，留空生成新键 > ").strip() or uuid4().hex) if endpoint.key else None
        path = input("保存路径，留空只测试读取 > ").strip() if endpoint.artifact else ""
        result = self.client.send(endpoint, query, body, job_id, key, output=Path(path).expanduser() if path else None)
        self.remember(values, job_id, result)

    @staticmethod
    def prompt(field, default):
        choices = f" ({'/'.join(field.choices)})" if field.choices else ""
        hint = f" [{default}]" if default else ""
        value = input(f"{field.label}{choices}{hint} > ").strip() or default
        if not value:
            if field.required:
                raise ValueError(f"需要填写{field.label}。")
            return None
        parsed = field.parse(value)
        if field.required and not parsed:
            raise ValueError(f"需要填写{field.label}。")
        if field.choices and any(part not in field.choices for part in (parsed if isinstance(parsed, list) else [parsed])):
            raise ValueError(f"{field.label}取值无效。")
        return parsed

    def remember(self, values, job_id, result):
        result = result if isinstance(result, dict) else {}
        series_id = values.get("seriesId") or (values.get("seriesIds") or [None])[0]
        if series_id and series_id != self.recent.get("seriesId"):
            self.recent["seriesId"] = series_id
            self.recent.pop("episodeId", None)
        if values.get("episodeId"):
            self.recent["episodeId"] = values["episodeId"]
        next_job = result.get("jobId") or job_id
        if next_job and next_job != self.recent.get("jobId"):
            self.recent["jobId"] = next_job
            self.recent.pop("previewId", None)
        preview_id = result.get("previewId") or (result.get("preview") or {}).get("id")
        if preview_id and (not result.get("jobId") or result["jobId"] == job_id):
            self.recent["previewId"] = preview_id

    def run(self):
        show_endpoints()
        print(" 0. 退出 · ? 重显菜单")
        while True:
            choice = input("选择接口 > ").strip()
            if choice == "0":
                return
            if choice == "?":
                show_endpoints()
                continue
            try:
                if choice not in BY_NUMBER:
                    raise ValueError("请输入接口序号，或输入 ? 重显菜单。")
                self.ask(BY_NUMBER[choice])
            except (ValueError, OSError, HTTPException) as error:
                print(f"失败 · {error}")
            except KeyboardInterrupt:
                print("\n当前请求已中断。")


def query_pair(value):
    key, sep, val = value.partition("=")
    if not sep or not key:
        raise argparse.ArgumentTypeError("用 NAME=VALUE 指定查询参数。")
    return key, val


def main(argv=None):
    parser = argparse.ArgumentParser(description="逐项测试与调试 Python /v1 接口")
    parser.add_argument("--url", help="API 基地址，允许反向代理前缀")
    parser.add_argument("--token-file", type=Path, help="API 密钥文件")
    parser.add_argument("--without-token", action="store_true", help="省略鉴权头，用于测试 401")
    parser.add_argument("--timeout", type=float, default=60, help="请求超时秒数，默认 60")
    parser.add_argument("--list", action="store_true", help="列出所有可测接口")
    parser.add_argument("--endpoint", choices=tuple(BY_NAME), help="单次调用指定接口")
    parser.add_argument("--query", action="append", type=query_pair, default=[], metavar="NAME=VALUE", help="可重复传入查询参数")
    parser.add_argument("--job-id", help="任务路由中的 ID")
    parser.add_argument("--body", metavar="JSON", help="POST 原始请求体")
    parser.add_argument("--idempotency-key", help="提交任务时可重复使用的请求键")
    parser.add_argument("--expect", type=int, metavar="STATUS", help="期望 HTTP 状态码，例如 400")
    parser.add_argument("--output", type=Path, help="保存响应，目标文件须不存在")
    args = parser.parse_args(argv)
    if args.list:
        show_endpoints()
        return 0
    if args.endpoint is None and (args.query or args.job_id or args.body is not None or args.output is not None
                                  or args.idempotency_key or args.expect is not None):
        parser.error("单次请求参数需要 --endpoint。")
    if not 0 < args.timeout < float("inf"):
        parser.error("--timeout 需要有限正数。")
    if args.expect is not None and not 100 <= args.expect <= 599:
        parser.error("--expect 须为 HTTP 状态码。")
    try:
        client = Client(args)
        if args.endpoint is not None:
            endpoint = BY_NAME[args.endpoint]
            if args.body is not None and endpoint.method != "POST":
                parser.error("--body 仅用于 POST。")
            client.send(endpoint, args.query, args.body, args.job_id, args.idempotency_key, args.expect,
                        args.output.expanduser() if args.output is not None else None)
        else:
            Console(client).run()
    except (ValueError, OSError, HTTPException) as error:
        print(f"失败 · {error}")
        return 1
    except (EOFError, KeyboardInterrupt):
        print()
        return 130 if args.endpoint else 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
