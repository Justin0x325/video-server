# SPDX-License-Identifier: GPL-3.0-only
"""Download the four Hongguo hot rankings through the local download Worker."""

import argparse
import logging
import os
import re
import secrets
import shutil
import subprocess
import time
from contextlib import contextmanager
from http.client import HTTPException
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Thread
from uuid import uuid4

if __package__:
    from .test_api import Api, ROOT, metadata_runtime
else:
    from test_api import Api, ROOT, metadata_runtime


RANKINGS = {
    "hot-drama": "综合热播榜",
    "hot-real-drama": "真人热播榜",
    "hot-comic-drama": "漫剧热播榜",
    "hot-ai-drama": "AI 热播榜",
}
LOG = logging.getLogger("hongguo.hot_rankings")
# The category API requires a limit. Use its largest valid page limit so normal scans end at the source's last page.
MAX_CATEGORY_PAGES = (2**53 - 1) // 30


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
        elif line.startswith("[Rank Download] "):
            LOG.debug("%s", line.strip())
    if port is None:
        ready.put((None, startup_error))


@contextmanager
def local_worker(output_dir, state_dir):
    node, env = metadata_runtime("榜单下载")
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
            api = Api(f"http://127.0.0.1:{port}")
            api.token = token
            api.get("health")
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


def submit_rankings(api, run_id):
    jobs = {}
    reused = []
    for category, label in RANKINGS.items():
        result = api.post("category-download-jobs", {
            "source": "hongguo", "category": category, "maxPages": MAX_CATEGORY_PAGES,
        }, key=f"hot-rank:{run_id}:{category}")
        route = f"download-jobs/{result['id']}"
        jobs[route] = label
        LOG.info("%s · %s · %s", label, "继续批次" if result["reused"] else "新建批次", result["id"])
        if result["reused"]:
            reused.append(route)
    for route in reused:
        job = api.get(route, limit=1)
        if job["status"] == "paused":
            api.post(f"{route}/resume")
            job = api.get(route, limit=1)
        if job["status"] == "completed_with_errors":
            api.post(f"{route}/retry")
    return jobs


def wait_for_rankings(api, jobs):
    remaining = dict(jobs)
    summaries = {}
    finished = {}
    while remaining:
        api.get("health")
        for route, label in list(remaining.items()):
            job = api.get(route, limit=1)
            counts, scan = job["counts"], job["scan"]
            status = job["status"]
            summary = (
                f"{job['phase']}/{status} · 已选 {job['seriesTotal']} 剧，扫描 {scan['pagesScanned']} 页"
                f" · 分集完成 {counts['completed']}/{job['episodeTotal']}"
                f"，下载中 {counts['downloading']}，重试 {counts['retrying']}，失败 {counts['failed']}"
                f"，剧目核对失败 {job['items']['failed']}"
            )
            if scan["stopReason"]:
                summary += f" · {scan['stopReason']}"
            if job.get("error"):
                summary += f" · {job['error']}"
            if summaries.get(route) != summary:
                LOG.info("%s · %s", label, summary)
                summaries[route] = summary
            if status != "running":
                finished[route] = status, scan["stopReason"]
                del remaining[route]
        if remaining:
            time.sleep(5)
    return finished


def wait_for_metadata(api):
    previous = None
    while True:
        health = api.get("health")
        pending = health["metadataPending"]
        if not pending:
            return health["metadataWriteFailures"]
        if pending != previous:
            LOG.info("等待 %d 个分集核对元数据。", pending)
            previous = pending
        time.sleep(5)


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
            finished = wait_for_rankings(api, submit_rankings(api, run_id))
            metadata_failures = wait_for_metadata(api)
            if metadata_failures:
                LOG.error("有 %d 个分集的元数据写入失败，详细原因见日志。", metadata_failures)
            if not metadata_failures and all(result == ("completed", "end_of_catalog") for result in finished.values()):
                marker.unlink()
                LOG.info("四个榜单均已扫描到末页，视频和元数据已处理完成。")
                return 0
            if any(status == "cancelled" or stop == "repeated_pages" for status, stop in finished.values()):
                marker.unlink()
                LOG.error("部分榜单未处理到末页。下次运行会重新扫描，已校验文件可以复用。")
            else:
                LOG.error("本轮未完成。修复日志中的错误后，用同一目录重新运行可继续。")
            return 1
    except KeyboardInterrupt:
        LOG.warning("已停止。用同一目录重新运行可继续。")
        return 130
    except (OSError, RuntimeError, HTTPException) as error:
        LOG.error("榜单下载失败：%s", error)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
