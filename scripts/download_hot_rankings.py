# SPDX-License-Identifier: GPL-3.0-only
"""Download the four Hongguo hot rankings through the local download Worker."""

import argparse
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import time
from contextlib import contextmanager
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Thread
from urllib.parse import urlencode
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]

RANKINGS = {
    "hot-drama": "综合热播榜",
    "hot-real-drama": "真人热播榜",
    "hot-comic-drama": "漫剧热播榜",
    "hot-ai-drama": "AI 热播榜",
}
LOG = logging.getLogger("hongguo.hot_rankings")
class LocalApi:
    def __init__(self, port, token):
        self.port = port
        self.token = token

    def request(self, method, route, body=None, key=None, **query):
        headers = {"Authorization": f"Bearer {self.token}"}
        if key:
            headers["Idempotency-Key"] = key
        if body is not None:
            headers["Content-Type"] = "application/json"
        target = "/v1/" + route + ("?" + urlencode(query) if query else "")
        connection = HTTPConnection("127.0.0.1", self.port, timeout=45)
        try:
            connection.request(method, target, json.dumps(body) if body is not None else None, headers)
            with connection.getresponse() as response:
                value = json.load(response)
                if response.status not in (200, 202):
                    raise RuntimeError(value.get("message", f"HTTP {response.status}"))
                return value
        finally:
            connection.close()


def configure_logging(log_file):
    file_handler = logging.FileHandler(log_file, encoding="utf-8")
    file_handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    console_handler = logging.StreamHandler()
    console_handler.setLevel(logging.INFO)
    console_handler.setFormatter(logging.Formatter("%(message)s"))
    logging.basicConfig(level=logging.DEBUG, handlers=[file_handler, console_handler])


def read_worker_startup(output, ready):
    port = None
    startup_error = "Worker 在监听前退出，请检查运行依赖。"
    for line in output:
        match = re.fullmatch(r"\[Download Service\] (\d+)\s*", line)
        if match and port is None:
            port = int(match[1])
            ready.put((port, None))
        elif line.startswith(("[Startup] ", "[Download Service] ")):
            startup_error = line.strip()
        elif line.startswith(("[Rank Download] ", "[Upstream] ")):
            LOG.debug("%s", line.strip())
    if port is None:
        ready.put((None, startup_error))


@contextmanager
def local_worker(output_dir, state_dir):
    env = os.environ.copy()
    runtime = ROOT / ".runtime"
    for binary_dir in sorted(runtime.glob("ffmpeg-*/bin"), reverse=True):
        env["PATH"] = str(binary_dir) + os.pathsep + env.get("PATH", "")
    local_nodes = sorted(runtime.glob("node-v24*-linux-*/bin/node"), reverse=True)
    node = str(local_nodes[0]) if local_nodes else shutil.which("node")
    if node is None:
        raise RuntimeError("需要 Node.js，请运行 bash setup.sh --install-only。")
    env["PATH"] = str(Path(node).parent) + os.pathsep + env.get("PATH", "")
    if not all(shutil.which(tool, path=env.get("PATH")) for tool in ("ffmpeg", "ffprobe")):
        raise RuntimeError("榜单下载需要 FFmpeg 和 FFprobe。Linux 可先运行 bash setup.sh --install-only。")
    token = secrets.token_hex(32)
    env.update(
        HG_DOWNLOAD_SERVICE_TOKEN=token,
        HG_DOWNLOAD_SERVICE_PORT="0",
        HG_DOWNLOAD_SERVICE_DATA=str(state_dir),
        HG_DOWNLOAD_SERVICE_OUTPUT=str(output_dir),
        HG_DOWNLOAD_RANK_WORKER="1",
    )
    with subprocess.Popen(
        [node, str(ROOT / "main.js")], cwd=ROOT, env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        encoding="utf-8", errors="replace", start_new_session=os.name != "nt",
    ) as worker:
        ready = SimpleQueue()
        reader = Thread(target=read_worker_startup, args=(worker.stdout, ready), daemon=True)
        reader.start()
        try:
            try:
                port, error = ready.get(timeout=30)
            except Empty:
                raise RuntimeError("等待本地下载 Worker 启动超时。") from None
            if error:
                raise RuntimeError(error)
            api = LocalApi(port, token)
            api.request("GET", "health")
            yield api
        finally:
            worker.stdin.close()
            try:
                worker.wait(timeout=15)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait()
            reader.join()


def current_run(state_dir):
    marker = state_dir / "rank-run.txt"
    try:
        run_id = marker.read_text(encoding="ascii").strip()
    except FileNotFoundError:
        run_id = uuid4().hex
        temporary = marker.with_suffix(".tmp")
        temporary.write_text(run_id, encoding="ascii")
        temporary.replace(marker)
    if not re.fullmatch(r"[0-9a-f]{32}", run_id):
        raise RuntimeError("榜单批次记录无效，请检查资料目录。")
    return run_id, marker


def submit_rankings(api, run_id, manifest):
    if manifest.exists():
        batches = json.loads(manifest.read_text(encoding="utf-8"))
    else:
        batches = {ranking: api.request("GET", "rankings", ranking=ranking)["results"] for ranking in RANKINGS}
        if any(not rows for rows in batches.values()):
            raise RuntimeError("榜单为空，请稍后重新查询。")
        temporary = manifest.with_suffix(".tmp")
        temporary.write_text(json.dumps(batches, ensure_ascii=False), encoding="utf-8")
        temporary.replace(manifest)
    jobs = {}
    for category, label in RANKINGS.items():
        items = [{"source": row["source"], "seriesId": row["seriesId"],
                  "types": ["media", "metadata", "comments", "danmaku"]} for row in batches[category]]
        result = api.request("POST", "download-jobs", {"items": items}, key=f"hot-rank:v2:{run_id}:{category}")
        jobs[f"download-jobs/{result['batchId']}"] = label
        LOG.info("%s · %s · %s", label, "继续批次" if result["reused"] else "新建批次", result["batchId"])
    return jobs


def wait_for_rankings(api, jobs):
    remaining = dict(jobs)
    summaries = {}
    finished = {}
    while remaining:
        api.request("GET", "health")
        for route, label in list(remaining.items()):
            job = api.request("GET", route, limit=100)
            status = job["status"]
            items = job["items"]
            while job["nextOffset"] is not None:
                job = api.request("GET", route, limit=100, offset=job["nextOffset"])
                items.extend(job["items"])
            counts = {}
            for item in items:
                for kind, task in item["tasks"].items():
                    total, completed, failed = counts.get(kind, (0, 0, 0))
                    counts[kind] = (total + task["total"], completed + task["completed"], failed + task["failed"])
            summary = f"{status} · 已选 {job['seriesTotal']} 剧" + "".join(
                f" · {kind} {completed}/{total} 失败 {failed}" for kind, (total, completed, failed) in sorted(counts.items()))
            if summaries.get(route) != summary:
                LOG.info("%s · %s", label, summary)
                summaries[route] = summary
            if status not in ("running", "pending"):
                finished[route] = status
                del remaining[route]
        if remaining:
            time.sleep(5)
    return finished


def main():
    parser = argparse.ArgumentParser(description="下载红果四个热播榜的全部可下载分集。")
    parser.add_argument("--output-dir", type=Path, required=True, help="视频输出根目录，剧目子目录以节目 ID 命名。")
    args = parser.parse_args()
    try:
        log_dir = Path.cwd() / "log"
        log_dir.mkdir(exist_ok=True)
        log_file = log_dir / "download_hot_rankings.log"
        configure_logging(log_file)
        output_dir = args.output_dir.expanduser().resolve()
        LOG.info("输出目录 %s", output_dir)
        LOG.info("日志文件 %s", log_file)
        output_dir.mkdir(parents=True, exist_ok=True)
        state_dir = output_dir / ".hongguo-rank-state"
        with local_worker(output_dir, state_dir) as api:
            run_id, marker = current_run(state_dir)
            manifest = state_dir / f"rank-items-{run_id}.json"
            finished = wait_for_rankings(api, submit_rankings(api, run_id, manifest))
            marker.unlink()
            manifest.unlink()
            if all(status in ("completed", "skipped") for status in finished.values()):
                LOG.info("四个榜单的视频和元数据已处理完成。")
                return 0
            LOG.error("部分批次有失败。下次运行创建补缺批次，已就绪文件会复用。")
            return 1
    except KeyboardInterrupt:
        LOG.warning("已停止。用同一目录重新运行可继续。")
        return 130
    except (OSError, RuntimeError, HTTPException) as error:
        LOG.error("榜单下载失败：%s", error)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
