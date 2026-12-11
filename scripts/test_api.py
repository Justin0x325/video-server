# SPDX-License-Identifier: GPL-3.0-only
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
import time
from datetime import datetime
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from pathlib import Path
from urllib.parse import quote, urlencode, urlsplit, urlunsplit
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / ".runtime"
SOURCES = {"hongguo": "红果", "xifan": "西饭", "hema": "河马"}
STATUSES = {
    "running": "进行中", "completed": "已完成", "completed_with_errors": "已完成，有失败",
    "pending": "排队", "downloading": "下载中", "failed": "失败", "stopped": "已停止",
    "paused": "已暂停", "resumed": "已恢复", "cancelled": "已取消", "checking": "核对中",
    "ready": "已核对", "applying": "正在补全", "applied": "已提交补全",
}
METADATA_STATUSES = {"pending": "待采", "retry": "待重试", "completed": "已完成", "failed": "失败",
                     "unknown": "无采集记录", "skipped": "已跳过"}
PHASES = {"catalog": "扫描目录", "submit": "核对并入队", "check": "核对更新", "settled": "已完成入队"}
BATCH_TYPES = {"series": "整剧下载批次", "category": "分类下载批次"}
SERIES_STATUSES = {"pending": "待处理", "submitted": "已处理", "failed": "核对失败"}
MENU = """
1. 检查服务        2. 按 ID 查剧
3. 批量提交任务    4. 查询任务状态
5. 重试失败        6. 搜索短剧
7. 分类浏览        8. 检查或执行更新
9. 历史下载批次   10. 按剧目 ID 补录元数据
11. 红果榜单      12. 查询整剧元数据
13. 查询单集资料  14. 查询就绪成品
15. 读取就绪文件   0. 退出
"""


class Api:
    def __init__(self, address):
        url = urlsplit(address)
        if (
            url.scheme not in ("http", "https") or not url.hostname
            or url.username is not None or url.query or url.fragment
            or url.port == 0
        ):
            raise ValueError("接口地址必须是 HTTP 或 HTTPS 基地址。")
        self.host = url.hostname
        self.port = url.port
        path = url.path.rstrip("/")
        if path.endswith("/v1"):
            path = path[:-3]
        self.prefix = f"{path}/v1"
        self.address = urlunsplit((url.scheme, url.netloc, path, "", ""))
        self.connection_type = HTTPSConnection if url.scheme == "https" else HTTPConnection
        self.token = ""

    def get(self, route, **query):
        if query:
            route = f"{route}?{urlencode(query)}"
        return self.request("GET", route)

    def post(self, route, body=None, key=None):
        return self.request("POST", route, body, key)

    def request(self, method, route, body=None, key=None):
        headers = {"Authorization": f"Bearer {self.token}"}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        if key:
            headers["Idempotency-Key"] = key
        connection = self.connection_type(self.host, self.port, timeout=60)
        try:
            connection.request(method, f"{self.prefix}/{route}", data, headers)
            with connection.getresponse() as response:
                try:
                    result = json.loads(response.read())
                except ValueError:
                    raise RuntimeError(f"HTTP {response.status} · 接口未返回有效 JSON") from None
                if not isinstance(result, dict):
                    raise RuntimeError(f"HTTP {response.status} · 接口返回格式不符合预期")
                if not 200 <= response.status < 300:
                    raise RuntimeError(f"HTTP {response.status} · {result.get('error') or response.reason}")
                return result
        finally:
            connection.close()


    def download_file(self, route, destination, **query):
        headers = {"Authorization": f"Bearer {self.token}"}
        connection = self.connection_type(self.host, self.port, timeout=60)
        temporary = None
        try:
            connection.request("GET", f"{self.prefix}/{route}?{urlencode(query)}", headers=headers)
            with connection.getresponse() as response:
                if response.status != 200:
                    try:
                        result = json.load(response)
                    except ValueError:
                        result = None
                    error = result.get("error", response.reason) if isinstance(result, dict) else response.reason
                    raise RuntimeError(f"HTTP {response.status} · {error}")
                with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".api-download-", delete=False) as output:
                    temporary = Path(output.name)
                    shutil.copyfileobj(response, output)
                length = response.getheader("Content-Length")
                if length is not None and temporary.stat().st_size != int(length):
                    raise RuntimeError("文件传输未完成。")
                os.link(temporary, destination)
        finally:
            connection.close()
            if temporary:
                temporary.unlink(missing_ok=True)


def read_api_token(api, token_file):
    token = "" if token_file else os.environ.get("HG_PYTHON_SERVICE_TOKEN", "")
    if not token_file and api.host in ("127.0.0.1", "localhost", "::1"):
        token_file = RUNTIME / "api-token"
    if not token:
        if not token_file:
            raise RuntimeError("远端接口请用 --token-file 或 HG_PYTHON_SERVICE_TOKEN 提供 API 密钥。")
        try:
            token = token_file.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            raise RuntimeError(f"无法读取 API 密钥 {token_file}。") from None
    if not token or any(not "!" <= char <= "~" for char in token):
        raise RuntimeError("API 密钥格式无效。")
    return token


def metadata_runtime(operation="补录"):
    env = os.environ.copy()
    system_node = shutil.which("node")
    candidates = [system_node] if system_node else []
    linux_runtime = {"x86_64": ("x64", "linux64"), "aarch64": ("arm64", "linuxarm64"),
                     "arm64": ("arm64", "linuxarm64")}.get(platform.machine())
    if platform.system() == "Linux" and linux_runtime:
        node_arch, ffmpeg_arch = linux_runtime
        candidates.extend(str(file) for file in sorted(RUNTIME.glob(f"node-v*-linux-{node_arch}/bin/node"), reverse=True))
        if not shutil.which("ffprobe"):
            probes = sorted(RUNTIME.glob(f"ffmpeg-*-{ffmpeg_arch}-gpl*-8.1/bin/ffprobe"), reverse=True)
            for probe in probes:
                if os.access(probe, os.X_OK):
                    env["PATH"] = str(probe.parent) + os.pathsep + env.get("PATH", "")
                    break
    for executable in candidates:
        try:
            result = subprocess.run(
                [executable, "-e", 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)'],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if result.returncode == 0:
            return executable, env
    raise RuntimeError(f"{operation}需要 Node.js 24+。Linux 可先运行 bash setup.sh --install-only。")


def refresh_metadata(series_id, options, *, preview=False):
    series_id = series_id.strip()
    if not series_id:
        raise RuntimeError("请输入要补录的剧目 ID。")
    node, env = metadata_runtime()
    command = [node, str(ROOT / "src/native/refresh-metadata.js"), f"--series-id={series_id}"]
    if options.data_dir:
        command.extend(["--data-dir", str(options.data_dir.resolve())])
    if options.output_dir:
        command.extend(["--output-dir", str(options.output_dir.resolve())])
    if preview:
        command.append("--dry-run")
    return subprocess.run(command, env=env).returncode


def confirm(prompt):
    if input(f"{prompt}？输入 y 确认 > ").strip().lower() == "y":
        return True
    print("已取消操作。")
    return False


def ask_number(label, default, minimum=1):
    value = input(f"{label} [{default}] > ").strip()
    if not value:
        return default
    if value.isascii() and value.isdecimal() and len(value) <= 16:
        number = int(value)
        if minimum <= number <= 2**53 - 1:
            return number
    raise RuntimeError(f"{label}请输入有效整数。")


def job_label(job):
    return (
        job.get("title") or job.get("categoryName") or job.get("category")
        or job.get("seriesId") or job.get("jobId") or job["id"]
    )


def batch_heading(job):
    created_at = job.get("createdAt")
    date = (
        datetime.fromtimestamp(created_at / 1000).strftime("%Y-%m-%d %H:%M:%S")
        if created_at else "时间未知"
    )
    batch_type = BATCH_TYPES[job["type"]]
    status = STATUSES.get(job["status"], job["status"])
    return f"{date} · {batch_type} · {job['seriesTotal']} 部短剧 · {status}"


def format_progress(job, include_title=True):
    counts = job["counts"]
    status = job["status"]
    if "jobId" in job:
        lines = [f"{job['jobId']} · {STATUSES.get(status, status)}"] if include_title else []
        lines.append(f"完成 {counts['completedSeries']}/{counts['totalSeries']} 部 · 有错误 {counts['seriesWithErrors']} 部")
        for series in job.get("series", []):
            lines.append(f"{SOURCES.get(series['source'], series['source'])} / {series['seriesId']}")
            for key, label in (("media", "介质"), ("metadata", "元数据")):
                if key not in series:
                    continue
                progress = series[key]
                target = progress["targetEpisodes"] if progress["targetEpisodes"] is not None else "待核对"
                progress_status = STATUSES.get(progress["status"], progress["status"])
                detail = f"  {label} {progress['completedEpisodes']}/{target} 集 · {progress_status}"
                if progress.get("seriesMetadataStatus"):
                    detail += f" · 整剧 JSON {progress['seriesMetadataStatus']}"
                if progress.get("retryAt"):
                    retry = datetime.fromtimestamp(progress["retryAt"] / 1000).isoformat(timespec="seconds")
                    detail += f" · 重试 {retry}"
                if progress.get("error"):
                    detail += f" · {progress['error']}"
                lines.append(detail)
        if job.get("preview"):
            preview = job["preview"]
            lines.append(f"更新核对 {preview['status']} · {preview['checked']}/{preview['seriesTotal']} 部")
        return "\n".join(lines)
    lines = [
        f"视频已下载 {counts['completed']} · 下载中 {counts['downloading']} · 排队 {counts['queued']} · "
        f"自动重试 {counts['retrying']} · 失败 {counts['failed']} · 暂停 {counts['held']}",
    ]
    if include_title:
        lines.insert(0, f"{job_label(job)} · {STATUSES.get(status, status)}")
    phase = PHASES.get(job.get("phase"))
    if phase:
        lines.append(phase)
    metadata = job.get("metadataCounts")
    if metadata:
        lines.append(f"元数据已完成 {metadata['completed']} · 待采 {metadata['pending']} · 失败 {metadata['failed']}")
        if metadata.get("skipped"):
            lines[-1] += f" · 跳过 {metadata['skipped']}"
    admission = job.get("admission") or {}
    if admission.get("downloaded") is not None:
        lines.append(
            f"本轮下载 {admission['downloaded']}/{admission['required']} · "
            f"本地已有 {admission['existing']} · 沿用队列 {admission['shared']}"
        )
    if job.get("scan"):
        scan = job["scan"]
        lines.append(f"分类第 {scan['round']} 轮 · 已扫 {scan['pagesScanned']} 页 · 已选 {scan['selected']} 部")
    if job.get("preview"):
        preview = job["preview"]
        state = preview["status"]
        lines.append(
            f"增量{STATUSES.get(state, state)} · 已核对 {preview['checked']}/{preview['seriesTotal']} 部 · "
            f"可补 {preview['counts']['pending']} 集"
        )
    if job.get("error"):
        lines.append(f"批次提示 · {job['error']}")
    return "\n".join(lines)


class Console:
    def __init__(self, api, options):
        self.api = api
        self.options = options
        self.selected_series_id = ""
        self.keys = {}
        address_id = hashlib.sha256(api.address.encode("utf-8")).hexdigest()[:16]
        self.job_path = RUNTIME / f"test-api-{address_id}.last-job"
        try:
            self.last_job = self.job_path.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            self.last_job = ""

    def remember_job(self, job_id):
        if self.last_job == job_id:
            return
        self.last_job = job_id
        temporary = None
        try:
            self.job_path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self.job_path.parent, delete=False
            ) as file:
                temporary = Path(file.name)
                file.write(job_id + "\n")
            temporary.replace(self.job_path)
        except OSError:
            print("最近任务只记在本次会话中。")
            if temporary:
                try:
                    temporary.unlink()
                except OSError:
                    pass

    def run(self):
        actions = {
            "1": self.health, "2": self.series, "3": self.submit_series,
            "4": self.progress, "5": self.retry, "6": self.search,
            "7": self.category, "8": self.manage, "9": self.history, "10": self.refresh_metadata,
            "11": self.rankings, "12": self.series_metadata, "13": self.episode_metadata,
            "14": self.list_artifacts, "15": self.read_artifact,
        }
        while True:
            print(MENU)
            choice = input("选择步骤 > ").strip()
            if choice == "0":
                return
            if choice not in actions:
                print("请输入 0 到 15。")
                continue
            try:
                if choice != "10" and not self.api.token:
                    self.api.token = read_api_token(self.api, self.options.token_file)
                actions[choice]()
            except KeyError as error:
                print(f"接口响应缺少字段 {error}。")
            except (OSError, HTTPException, RuntimeError) as error:
                print(f"操作失败 · {error}")

    def health(self):
        result = self.api.get("health")
        print(f"Worker 状态 {result.get('worker', '未知')}")

    def ask_series(self):
        shortcut = " · s 使用已选短剧" if self.selected_series_id else ""
        series_id = input(f"剧目 ID{shortcut} · 回车返回 > ").strip()
        if series_id.lower() == "s":
            series_id = self.selected_series_id
            if not series_id:
                print("请先查询或从列表选择一部短剧。")
        if not series_id:
            return None
        return self.series_request(series_id)

    @staticmethod
    def series_request(series_id):
        prefix = series_id.split(":", 1)[0]
        return {"seriesId": series_id, "source": prefix if prefix in ("xifan", "hema") else "hongguo"}

    def series_metadata(self):
        query = self.ask_series()
        if query:
            print(json.dumps(self.api.get("series/metadata", **query), ensure_ascii=False, indent=2))

    def episode_metadata(self):
        query = self.ask_series()
        if not query:
            return
        episode_id = input("分集 ID · 回车返回 > ").strip()
        if episode_id:
            print(json.dumps(self.api.get("episode/metadata", **query, episodeId=episode_id), ensure_ascii=False, indent=2))

    def list_artifacts(self):
        query = self.ask_series()
        if query:
            print(json.dumps(self.api.get("artifacts", **query), ensure_ascii=False, indent=2))

    def read_artifact(self):
        series = self.ask_series()
        if not series:
            return
        choice = input("1 单集视频 · 2 单集 JSON · 3 整剧 JSON · 回车返回 > ").strip()
        if not choice:
            return
        if choice not in ("1", "2", "3"):
            raise RuntimeError("请选择 1、2 或 3。")
        series_id = series["seriesId"]
        query = {"seriesId": series_id, "type": "media" if choice == "1" else "metadata"}
        if choice != "3":
            episode_id = input("分集 ID · 回车返回 > ").strip()
            if not episode_id:
                return
            query["episodeId"] = episode_id
        ext = ".mp4" if choice == "1" else ".json"
        name = quote(query.get("episodeId", series_id), safe="") + ext
        destination = Path(input(f"保存路径 [{name}] > ").strip() or name).expanduser()
        self.api.download_file("artifacts/file", destination, **query)
        print(f"已保存到 {destination}")

    def refresh_metadata(self):
        body = self.ask_series()
        if body is None:
            return
        action = input("回车补录，输入 p 预览本地分集，输入 q 返回 > ").strip().lower()
        if action == "q":
            return
        if action not in ("", "p"):
            print("请输入 p、q 或直接回车。")
            return
        if action == "":
            print("补录读取本机下载目录，请先停止使用同一资料目录的 Worker。", flush=True)
        result = refresh_metadata(body["seriesId"], self.options, preview=(action == "p"))
        if result != 0:
            print(f"补录结束，退出码 {result}。请查看上方的分集结果。")

    def series(self):
        body = self.ask_series()
        if body is None:
            return
        result = self.api.get("series", **body)
        self.selected_series_id = body["seriesId"]
        print(result["title"])
        print(
            f"总计 {result['total']} 集 · 目录列出 {result['listed']} 集 · "
            f"可下载 {result['downloadable']} 集 · 锁定 {result['locked']} 集"
        )
        for episode in result.get("episodes", []):
            print(f"第 {episode['index']} 集 · {episode['title']}" + (" · 锁定" if episode["locked"] else ""))

    def submit(self, route, body):
        signature = (route, json.dumps(body, sort_keys=True))
        key = self.keys.setdefault(signature, uuid4().hex)
        result = self.api.post(route, body, key=key)
        job_id = result.get("jobId") or result["id"]
        self.remember_job(job_id)
        print("沿用已有任务" if result.get("reused") else "任务已提交")
        print(f"任务 ID {job_id}")

    def ask_outputs(self):
        choice = input("1 介质 · 2 元数据 · 3 两者 · 回车返回 > ").strip()
        if not choice:
            return None
        outputs = {"1": ["media"], "2": ["metadata"], "3": ["media", "metadata"]}
        if choice not in outputs:
            raise RuntimeError("请选择 1、2 或 3。")
        return outputs[choice]

    def submit_series(self):
        raw = input("剧目 ID（逗号或空格分隔） · s 用已选短剧 · 回车返回 > ").strip()
        if raw.lower() == "s":
            raw = self.selected_series_id or ""
        ids = list(dict.fromkeys(raw.replace(",", " ").replace("，", " ").split()))
        if not ids:
            return
        sources = {self.series_request(series_id)["source"] for series_id in ids}
        if len(sources) != 1:
            raise RuntimeError("同一批次请选择同一来源的剧目。")
        outputs = self.ask_outputs()
        if outputs:
            self.submit("download-jobs", {"source": sources.pop(), "seriesIds": ids, "outputs": outputs})
            self.selected_series_id = ids[0]

    def ask_job(self):
        default = f" [{self.last_job}]" if self.last_job else ""
        job_id = input(f"任务 ID{default} > ").strip() or self.last_job
        if not job_id:
            raise RuntimeError("请输入任务 ID。")
        return job_id

    def job(self, job_id, **query):
        if not query:
            query = {"limit": 1}
        job = self.api.get(f"download-jobs/{quote(job_id, safe='')}", **query)
        self.remember_job(job_id)
        return job

    def history(self):
        cursors = [None]
        while True:
            query = {"limit": 10}
            if cursors[-1] is not None:
                query["before"] = cursors[-1]
            page = self.api.get("download-jobs", **query)
            jobs = page["jobs"]
            if not jobs:
                print("这一页没有下载批次。")
            else:
                print(f"历史下载批次 · 第 {len(cursors)} 页")
            for number, job in enumerate(jobs, 1):
                if "jobId" in job:
                    print(f"{number}. {format_progress(job)}")
                    continue
                source = SOURCES.get(job["source"], job["source"])
                counts = job["counts"]
                print(f"{number}. {batch_heading(job)}")
                print(
                    f"   {source} / {job_label(job)} · 已完成 {counts['completed']}/{job['episodeTotal']} 集 · "
                    f"下载中 {counts['downloading']} · 排队 {counts['queued']} · 失败 {counts['failed']}"
                )
            previous = " · p 上一页" if len(cursors) > 1 else ""
            following = " · n 下一页" if page["nextBefore"] is not None else ""
            choice = input(f"序号看详情{previous}{following} · r 刷新到最新 · 回车返回 > ").strip().lower()
            if not choice:
                return
            if choice == "n" and page["nextBefore"] is not None:
                cursors.append(page["nextBefore"])
            elif choice == "p" and len(cursors) > 1:
                cursors.pop()
            elif choice == "r":
                cursors = [None]
            elif choice.isascii() and choice.isdecimal() and len(choice) <= 2 and 1 <= int(choice) <= len(jobs):
                self.progress(jobs[int(choice) - 1]["id"])
            else:
                print("请选择当前页的批次序号或翻页。")

    def progress(self, job_id=None):
        from_history = job_id is not None
        job_id = job_id or self.ask_job()
        job = self.job(job_id)
        if "jobId" in job:
            print(format_progress(job))
            if job["status"] == "running" and input("w 观察 · 回车返回 > ").strip().lower() == "w":
                self.watch(job_id)
            return
        if from_history:
            source = SOURCES.get(job["source"], job["source"])
            items = job["items"]
            print(f"批次详情 · {batch_heading(job)}")
            print(f"来源 {source} / {job_label(job)} · 批次 ID {job_id}")
            print(f"短剧已处理 {items['submitted']} 部 · 待处理 {items['pending']} 部 · 核对失败 {items['failed']} 部")
            print(format_progress(job, include_title=False))
        else:
            job = None
        default = "回车返回" if job else "回车查看摘要"
        choice = input(f"{default} · s 短剧清单 · f 失败分集 · a 全部分集 · w 观察 · r 重试 > ").strip().lower()
        if choice == "w":
            self.watch(job_id)
        elif choice in ("f", "a"):
            self.episodes(job_id, failed_only=choice == "f")
        elif choice == "r":
            self.retry(job_id, job)
        elif choice == "s":
            self.batch_series(job_id)
        elif not choice and job is None:
            print(format_progress(self.job(job_id)))
        elif choice:
            print("可选回车、s、f、a、w 或 r。")

    def batch_series(self, job_id):
        offset = 0
        route = f"download-jobs/{quote(job_id, safe='')}/series"
        while True:
            page = self.api.get(route, offset=offset, limit=10)
            print("批次短剧清单")
            if not page["series"]:
                print("批次暂时没有短剧。")
            for number, series in enumerate(page["series"], offset + 1):
                title = series["title"]
                status = SERIES_STATUSES.get(series["status"], series["status"])
                print(f"{number}. {title} · {status}")
                if series.get("error"):
                    print(f"   {series['error']}")
            offset = page["nextOffset"]
            if offset is None or input("回车看下一页 · 0 返回 > ").strip():
                return

    def watch(self, job_id):
        print("每 3 秒查询一次，按 Ctrl+C 返回菜单。")
        last = None
        try:
            while True:
                job = self.job(job_id)
                summary = format_progress(job)
                if summary != last:
                    print(summary, flush=True)
                    last = summary
                metadata_pending = job.get("metadataCounts", {}).get("pending", 0)
                if job["status"] != "running" and (not metadata_pending or job["status"] in ("paused", "cancelled")):
                    return
                time.sleep(3)
        except KeyboardInterrupt:
            print("\n已停止观察。")

    def episodes(self, job_id, failed_only):
        offset = 0
        displayed = 0
        while True:
            job = self.job(job_id, offset=offset, limit=100 if failed_only else 20)
            failed_count = job["counts"]["failed"] + job.get("metadataCounts", {}).get("failed", 0)
            if offset == 0:
                print(format_progress(job))
                if failed_only and not failed_count:
                    print("当前没有失败分集。")
                    return
            for episode in job["episodes"]:
                status = episode["status"]
                metadata_status = episode.get("metadataStatus")
                if failed_only and metadata_status != "failed" and (status not in ("failed", "stopped") or episode.get("retryAt")):
                    continue
                detail = "自动重试" if episode.get("retryAt") else STATUSES.get(status, status)
                if metadata_status:
                    detail = f"视频已下载 · 元数据{METADATA_STATUSES.get(metadata_status, metadata_status)}"
                    if episode.get("metadataStage") == "details":
                        detail = f"视频与基础资料已就绪 · 评论弹幕{METADATA_STATUSES.get(metadata_status, metadata_status)}"
                    if episode.get("metadataSkipReason") == "video_missing":
                        detail = "视频已从原路径移除 · 元数据已跳过"
                title = f"{episode['title']} · " if episode.get("title") else ""
                print(f"{title}第 {episode.get('index', '未知')} 集 · {detail}")
                if episode.get("error"):
                    print(f"  {episode['error']}")
                if episode.get("metadataError"):
                    print(f"  {episode['metadataError']}")
                displayed += 1
            offset = job.get("nextOffset")
            if offset is None or (failed_only and displayed >= failed_count):
                if not displayed:
                    print("未找到分集明细。")
                return
            if not failed_only and input("回车看下一页 · 0 返回 > ").strip():
                return

    def retry(self, job_id=None, job=None):
        job_id = job_id or self.ask_job()
        if job is None:
            print(format_progress(self.job(job_id)))
        if confirm("重试此批次需要处理的失败项"):
            result = self.api.post(f"download-jobs/{quote(job_id, safe='')}/retry")
            print(f"重新入队 {result['count']} 集 · 重试元数据 {result.get('metadataCount', 0)} 集 · 重新核对 {result['seriesCount']} 部")
            if result.get("catalog"):
                print("已恢复失败的目录扫描。")

    def ask_source(self):
        choice = input("1 红果 · 2 西饭 · 3 河马 [1] > ").strip() or "1"
        sources = {"1": "hongguo", "2": "xifan", "3": "hema"}
        if choice not in sources:
            raise RuntimeError("来源可选 1、2 或 3。")
        return sources[choice]

    def browse_results(self, result, category=False):
        rows = result["results"]
        print(f"第 {result['page']} 页" if category else f"找到 {len(rows)} 部短剧")
        for number, row in enumerate(rows, 1):
            total = f" · {row['total']} 集" if row.get("total") is not None else ""
            rank = f" · 第 {row['rank']} 名" if row.get("rank") is not None else ""
            print(f"{number}. {row['title']}{total}{rank} · {row['seriesId']}")
        if not rows:
            print("没有找到短剧。")
        if result.get("error"):
            print(result["error"])
        next_hint = " · n 下一页" if category and result.get("nextPage") else ""
        download_hint = " · d 下载该分类" if category else ""
        choice = input(f"输入序号选剧{next_hint}{download_hint} · 回车返回 > ").strip().lower()
        if choice.isascii() and choice.isdecimal() and len(choice) <= len(str(len(rows))):
            number = int(choice)
            if 1 <= number <= len(rows):
                row = rows[number - 1]
                self.selected_series_id = row["seriesId"]
                print(f"已选 {row['title']}，在接受剧目 ID 的菜单中输入 s 使用。")
                return ""
        if category and choice == "n" and result.get("nextPage"):
            return choice
        if category and choice == "d":
            return choice
        return ""

    def search(self):
        source = self.ask_source()
        keyword = input("搜索关键词 > ").strip()
        if not keyword:
            return
        limit = ask_number("最多返回剧目数（1 至 100）", 20)
        if limit > 100:
            raise RuntimeError("最多返回 100 部短剧。")
        self.browse_results(self.api.get("search", source=source, q=keyword, limit=limit))

    def category(self):
        source = self.ask_source()
        if source == "hongguo":
            categories = [
                {"slug": "real-drama", "label": "真人剧"},
                {"slug": "comic-drama", "label": "漫剧"},
                {"slug": "ai-drama", "label": "AI 剧"},
            ] + [{**row, "group": "rank"} for row in self.api.get("rankings")["rankings"]]
        else:
            categories = self.api.get("categories", source=source)["categories"]
        if not categories:
            print("没有可用分类。")
            return
        for number, category in enumerate(categories, 1):
            print(f"{number}. {category['label']}")
        choice = input("分类序号 · 回车返回 > ").strip()
        if not choice:
            return
        if (not choice.isascii() or not choice.isdecimal() or len(choice) > len(str(len(categories)))
                or not 1 <= int(choice) <= len(categories)):
            raise RuntimeError("分类序号无效。")
        category = categories[int(choice) - 1]
        query = {"source": source, "category": category["slug"], "page": ask_number("起始页", 1)}
        def browse():
            if category.get("group") == "rank":
                return self.api.get("category-page", **query)
            if source == "hongguo":
                return self.api.get("categories", **query)
            return self.api.get("categories", source=source, genre=query["category"], page=query["page"])
        result = browse()
        genres = result.get("genres") or []
        if source == "hongguo" and category.get("group") != "rank" and genres:
            print("可选题材  " + " · ".join(f"{genre['label']} [{genre['slug']}]" for genre in genres))
            genre = input("题材编号 · 回车看全部 > ").strip()
            if genre:
                query["genre"] = genre
                result = browse()
        while True:
            action = self.browse_results(result, category=True)
            if action == "d":
                limits = self.category_limits()
                body = {"source": source, "category": category["slug"], "startPage": query["page"], **limits}
                if query.get("genre"):
                    body["genre"] = query["genre"]
                if confirm(f"从第 {query['page']} 页下载{SOURCES[source]}「{category['label']}」"):
                    self.submit("category-download-jobs", body)
                return
            if action != "n":
                return
            query["page"] = result["nextPage"]
            result = browse()

    def rankings(self):
        listings = self.api.get("rankings")["rankings"]
        for number, ranking in enumerate(listings, 1):
            print(f"{number}. {ranking['label']}")
        choice = input("榜单序号 · 回车返回 > ").strip()
        if not choice:
            return
        if not choice.isascii() or not choice.isdecimal() or len(choice) > 2 or not 1 <= int(choice) <= len(listings):
            raise RuntimeError("榜单序号无效。")
        result = self.api.get("rankings", ranking=listings[int(choice) - 1]["slug"])
        self.browse_results(result)

    def category_limits(self):
        pages = ask_number("最多扫描页数，0 不限", 1, minimum=0)
        series = ask_number("最多短剧数，0 不限", 5, minimum=0)
        limits = {key: value for key, value in (("maxPages", pages), ("maxSeries", series)) if value}
        if not limits:
            raise RuntimeError("请至少设置一个扫描上限。")
        return limits

    def manage(self):
        job_id = self.ask_job()
        route = f"download-jobs/{quote(job_id, safe='')}"
        job = self.job(job_id)
        print(format_progress(job))
        if "jobId" in job:
            self.manage_outputs(route, job)
            return
        choice = input("1 暂停 · 2 恢复 · 3 取消 · 4 继续扫分类 · 5 核对更新 · 6 确认补全 > ").strip()
        controls = {"1": "pause", "2": "resume", "3": "cancel", "5": "check-update"}
        if choice in controls:
            if choice == "3" and not confirm("取消本批次后续下载"):
                return
            result = self.api.post(f"{route}/{controls[choice]}")
            status = result["status"]
            print(f"已提交 · {STATUSES.get(status, status)}")
        elif choice == "4":
            scan = job.get("scan") or {}
            if not scan.get("canContinue"):
                print("这个批次当前没有可继续扫描的位置。")
                return
            body = {"round": scan["round"] + 1, **self.category_limits()}
            if confirm(f"从已保存的位置开始第 {body['round']} 轮扫描"):
                self.api.post(f"{route}/continue", body)
                print("已提交下一轮扫描。")
        elif choice == "6":
            preview = job.get("preview") or {}
            if preview.get("status") != "ready":
                print("请先核对更新，等状态显示已核对后再确认。")
                return
            if confirm(f"提交补全核对中的 {preview['counts']['pending']} 集"):
                self.api.post(f"{route}/apply-update", {"previewId": preview["id"]})
                print("已提交补全。")
        elif choice:
            print("请输入 1 到 6，或回车返回。")


    def manage_outputs(self, route, job):
        choice = input("1 检查更新 · 2 执行已核对的更新 · 回车返回 > ").strip()
        if choice == "1":
            outputs = self.ask_outputs()
            if not outputs:
                return
            body = {"outputs": outputs}
            if "metadata" in outputs:
                body["refreshSeriesMetadata"] = confirm("刷新现有整剧 JSON")
                body["refreshEpisodeMetadata"] = confirm("刷新现有分集 JSON")
            result = self.api.post(f"{route}/check-update", body)
            print(json.dumps(result, ensure_ascii=False, indent=2))
        elif choice == "2":
            preview = job.get("preview") or {}
            if preview.get("status") != "ready":
                print("请先完成更新检查。")
                return
            print(json.dumps(preview, ensure_ascii=False, indent=2))
            if confirm("按这份清单执行更新"):
                body = {"previewId": preview["id"]}
                planned = (preview.get("options") or {}).get("outputs") or []
                if len(planned) > 1:
                    print("可限定本次更新的类型。直接回车使用核对时的范围。")
                    outputs = self.ask_outputs()
                    if outputs:
                        body["outputs"] = outputs
                result = self.api.post(f"{route}/apply-update", body)
                if result.get("jobId"):
                    self.remember_job(result["jobId"])
                print(json.dumps(result, ensure_ascii=False, indent=2))
        elif choice:
            raise RuntimeError("请选择 1 或 2。")


def main():
    parser = argparse.ArgumentParser(description="红果下载服务接口测试与本地元数据补录")
    parser.add_argument("--url", help="API 基地址，支持 HTTP、HTTPS 和反代路径前缀")
    parser.add_argument("--token-file", type=Path, help="保存 API 密钥的文件")
    parser.add_argument("--data-dir", type=Path, help="元数据补录用的 Worker 资料目录")
    parser.add_argument("--output-dir", type=Path, help="元数据补录用的视频根目录")
    args = parser.parse_args()
    port = os.environ.get("HG_PYTHON_SERVICE_PORT", "8080")
    address = args.url or os.environ.get("HG_API_URL") or f"http://127.0.0.1:{port}"
    try:
        api = Api(address)
    except ValueError:
        print("接口地址无效，请检查 --url、HG_API_URL 或本地端口。")
        return 1

    print(f"红果下载服务接口测试 · {api.address}")
    try:
        Console(api, args).run()
    except (EOFError, KeyboardInterrupt):
        print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
