"""Collect programme JSON through the existing authenticated API, one title at a time."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing, suppress
from difflib import SequenceMatcher
from email.utils import parsedate_to_datetime
from http.client import HTTPConnection, HTTPSConnection, HTTPException
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time
import unicodedata
from urllib.parse import urlencode, urlsplit

from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE

ROOT = Path(__file__).resolve().parent
SEARCH_INTERVAL = 2.0
LOG = logging.getLogger("series_batch")


def normalize(title):
    text = unicodedata.normalize("NFKC", title).casefold()
    return "".join(c for c in text if c.isalnum())


def read_input(path):
    book = load_workbook(path, read_only=True, data_only=True)
    titles = defaultdict(list)
    try:
        first = True
        for row, (internal, value) in enumerate(book.worksheets[0].iter_rows(max_col=2, values_only=True), 1):
            if value is None or not str(value).strip():
                continue
            title = str(value).strip()
            key = normalize(title)
            if first and key in {"剧名", "短剧名", "短剧名称", "节目名称", "节目名", "名称", "title", "短剧标题"}:
                first = False
                continue
            first = False
            if not key or len(title) > 120:
                raise ValueError(f"Excel 第 {row} 行剧名标准化后为空或原名超过 120 字")
            if isinstance(internal, (int, float)) and abs(internal) >= 10**15:
                LOG.warning("第 %d 行内部 ID 是长数值，请核对 Excel 是否已舍入，建议使用文本列", row)
            titles[title].append((str(internal) if internal is not None else "", title))
    finally:
        book.close()
    if not titles:
        raise ValueError("第一张工作表的第二列没有剧名")
    return titles


class RequestFailed(Exception):
    pass


def match(key, response):
    if response.get("partial") or not isinstance(response.get("results"), list):
        raise RequestFailed("搜索结果不完整")
    normalized = normalize(key)
    exact, compatible, candidates, seen = [], [], [], set()
    for rank, item in enumerate(response["results"], 1):
        if not isinstance(item, dict):
            raise RequestFailed("搜索结果格式错误")
        sid, name = item.get("seriesId"), item.get("title")
        if (item.get("source") != "hongguo" or not isinstance(sid, str)
                or not re.fullmatch(r"[1-9][0-9]{5,29}", sid) or not isinstance(name, str) or not normalize(name)):
            raise RequestFailed("搜索结果身份或剧名无效")
        if sid in seen:
            continue
        seen.add(sid)
        other = normalize(name)
        score = SequenceMatcher(None, normalized, other, autojunk=False).ratio()
        row = (sid, name, item.get("total"), rank, score)
        if key == name:
            exact.append(row)
        elif normalized == other:
            compatible.append(row)
        elif score >= 0.60:
            candidates.append(row)
    if exact or compatible:
        return "matched", exact or compatible
    candidates.sort(key=lambda row: -row[-1])
    return ("candidates", candidates[:3]) if candidates else ("unmatched", [])


def valid_document(doc, sid):
    return (isinstance(doc, dict) and doc.get("kind") == "series" and doc.get("series_id") == sid
            and doc.get("source") == "hongguo" and isinstance(doc.get("schema_version"), int)
            and isinstance(doc.get("public"), dict) and doc["public"].get("status") == "available"
            and isinstance(doc.get("episodes"), list) and bool(doc["episodes"])
            and doc.get("listed_episodes") == len(doc["episodes"])
            and all(isinstance(row, dict) and isinstance(row.get("episode_id"), str) and row["episode_id"]
                    for row in doc["episodes"])
            and all(k in doc for k in ("fetched_at", "novel", "related_works", "recommendations")))


def quality(doc):
    public = doc["public"]
    return {"简介": public.get("description"), "封面": doc.get("cover_url"), "演员": public.get("cast"),
            "备案号": public.get("record_number"), "上线时间": public.get("published_at"),
            "评分": public.get("rating"), "热度": (public.get("heat") or {}).get("score"),
            "播放量": public.get("play_count"), "原著小说": (doc["novel"] or {}).get("book_id"),
            "系列作品": (doc["related_works"] or {}).get("seasons"),
            "相关推荐": (doc["recommendations"] or {}).get("items"),
            "节目评论": (public.get("reviews") or {}).get("items"), "分集目录": doc["episodes"]}


def atomic(path, writer):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, suffix=path.suffix) as f:
        tmp = Path(f.name)
    try:
        writer(tmp)
        tmp.replace(path)
    finally:
        with suppress(FileNotFoundError):
            tmp.unlink()


def retry_delay(header, fallback):
    if header:
        if header.isdigit():
            return max(1, int(header))
        try:
            return max(1, parsedate_to_datetime(header).timestamp() - time.time())
        except (ValueError, OverflowError, TypeError):
            pass
    return fallback


class Client:
    def __init__(self, url, token, db):
        self.url = urlsplit(url)
        if (not self.url.hostname or self.url.scheme not in ("http", "https") or self.url.username is not None
                or self.url.query or self.url.fragment):
            raise ValueError("请指定 Python API 基地址")
        self.prefix = self.url.path.rstrip("/")
        if not self.prefix.endswith("/v1"):
            self.prefix += "/v1"
        self.token = token
        self.db = db
        self.next_search = 0
        self.cooldown = db.execute("SELECT coalesce(max(until_ts),0) FROM requests").fetchone()[0]

    def get(self, route, key):
        search = route == "search"
        params = {"q": key, "limit": 10} if search else {"seriesId": key}
        target = f"{self.prefix}/{route}?" + urlencode({"source": "hongguo", **params})
        transport = HTTPSConnection if self.url.scheme == "https" else HTTPConnection
        for attempt in range(4):
            wait = max(self.cooldown - time.time(), self.next_search - time.monotonic() if search else 0)
            if wait > 0:
                time.sleep(wait)
            conn = transport(self.url.hostname, self.url.port, timeout=50)
            start = time.monotonic()
            if search:
                self.next_search = start + SEARCH_INTERVAL
            status, pause = 0, 0
            try:
                conn.request("GET", target, headers={"Authorization": "Bearer " + self.token})
                response = conn.getresponse()
                status = response.status
                if status == 200:
                    raw = response.read()
                    data = json.loads(raw)
                    if not isinstance(data, dict):
                        raise ValueError()
                    return data, raw
                if status in (401, 403):
                    raise RuntimeError(f"API 鉴权失败 HTTP {status}，请检查访问密钥")
                reason = f"HTTP {status}"
                if status not in (408, 429) and status < 500:
                    raise RequestFailed(reason)
                pause = retry_delay(response.getheader("Retry-After"), 60 if status == 429 else 2 ** (attempt + 1))
            except (OSError, HTTPException, ValueError) as exc:
                reason = type(exc).__name__
                pause = 2 ** (attempt + 1)
            finally:
                conn.close()
                elapsed = time.monotonic() - start
                if pause:
                    self.cooldown = time.time() + pause
                self.db.execute("INSERT INTO requests VALUES (?,?,?,?,?,?)",
                                (route, key, status, elapsed, attempt, self.cooldown))
                self.db.commit()
                LOG.info("%s HTTP=%s 耗时=%.2fs 重试=%d 等待=%.1fs", route, status, elapsed, attempt, pause)
        raise RequestFailed(reason)


def init_db(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS searches (key TEXT PRIMARY KEY, status TEXT, rows TEXT);
        CREATE TABLE IF NOT EXISTS requests (route TEXT, key TEXT, status INTEGER, seconds REAL,
                                              attempt INTEGER, until_ts REAL);
    """)


def save_series(client, sid, dest):
    if dest.is_file():
        try:
            doc = json.loads(dest.read_bytes())
        except (UnicodeError, ValueError):
            doc = None
        if valid_document(doc, sid):
            return "已存在", doc
        if isinstance(doc, dict) and (doc.get("series_id", sid) != sid or doc.get("source", "hongguo") != "hongguo"
                                      or doc.get("kind", "series") != "series"):
            raise RequestFailed("已有文件属于其他节目，未覆盖")
    doc, raw = client.get("series", sid)
    if not valid_document(doc, sid):
        raise RequestFailed("节目详情身份或结构不完整")
    atomic(dest, lambda tmp: tmp.write_bytes(raw))
    return "成功", doc


def ratio(n, total):
    return round(n / total, 6) if total else None


def sheet(book, name, headers, rows):
    ws = book.create_sheet(name)
    ws.freeze_panes = "A2"
    ws.append(headers)
    for index, row in enumerate(rows, 2):
        for col, value in enumerate(row, 1):
            cell = ws.cell(index, col)
            if isinstance(value, str):
                cell.value = ILLEGAL_CHARACTERS_RE.sub("", value)
                cell.data_type = "s"  # Keep IDs as text and never evaluate titles as formulas.
            else:
                cell.value = value
    ws.auto_filter.ref = ws.dimensions
    for column in ws[1]:
        ws.column_dimensions[column.column_letter].width = 25


def reports(root, db, titles, searches, outputs, counters, seconds):
    matched, review, missing, failures = [], [], [], []
    stats = Counter()
    requested = set()
    for key, (status, rows) in searches.items():
        stats[status] += 1
        inputs = titles[key]
        if status == "failed":
            failures.extend([*pair, "搜索", "", rows] for pair in inputs)
        elif status == "unmatched":
            missing.extend(inputs)
        elif status == "candidates":
            for pair in inputs:
                review.extend([*pair, name, sid, total, rank, round(score * 100, 2)]
                              for sid, name, total, rank, score in rows)
        else:
            stats["multiple"] += len(rows) > 1
            stats["exact"] += any(pair[1] == row[1] for pair in inputs for row in rows)
            stats["covered"] += any(outputs.get(row[0], ("",))[0] in ("成功", "已存在") for row in rows)
            for sid, name, total, rank, _ in rows:
                requested.add(sid)
                state, error = outputs.get(sid, ("待下载", ""))
                for internal, original in inputs:
                    matched.append([internal, original, name, sid, total, rank,
                                    "完全匹配" if original == name else "标准化匹配", state])
                    if error:
                        failures.append([internal, original, "详情", sid, error])
    counts = Counter(status for status, _ in outputs.values())
    ready = counts["成功"] + counts["已存在"]
    summary = {
        "输入行数": sum(map(len, titles.values())), "去重剧名": len(titles),
        "重复行数": sum(map(len, titles.values())) - len(titles), "已处理": len(searches),
        "匹配成功": stats["matched"], "完全匹配": stats["exact"], "标准化匹配": stats["matched"] - stats["exact"],
        "多ID剧名": stats["multiple"], "人工待审": stats["candidates"], "前10条未匹配": stats["unmatched"],
        "搜索失败": stats["failed"], "唯一节目ID": len(requested), "待下载": len(requested) - len(outputs),
        "本次新下载": counts["成功"], "已存在跳过": counts["已存在"], "详情失败": counts["失败"],
        "有效JSON数": ready, "JSON总字节": counters["bytes"], "有成果的剧名数": stats["covered"],
        "匹配率": ratio(stats["matched"], len(searches)), "采集成功率": ratio(ready, len(outputs)),
        "最终覆盖率": ratio(stats["covered"], len(titles)), "本次运行秒数": round(seconds, 2),
    }
    for route, label in (("search", "搜索"), ("series", "详情")):
        count, elapsed, retries, limited = db.execute(
            "SELECT count(*),avg(seconds),sum(attempt>0),sum(status=429) FROM requests WHERE route=?", (route,)
        ).fetchone()
        summary.update({label + "累计请求": count, label + "平均秒数": round(elapsed or 0, 3),
                        label + "累计重试": retries or 0, label + "累计429": limited or 0})
    book = Workbook()
    book.remove(book.active)
    common = ["内部ID", "原始剧名"]
    columns = common + ["红果剧名", "节目ID", "集数", "搜索排名"]
    sheet(book, "统计汇总", ["指标", "值"], summary.items())
    sheet(book, "匹配成功", columns + ["匹配方式", "下载状态"], matched)
    sheet(book, "人工待审", columns + ["相似度(%)"], review)
    sheet(book, "未匹配", common, missing)
    sheet(book, "失败记录", common + ["阶段", "节目ID", "原因"], failures)
    sheet(book, "字段覆盖率", ["字段", "有值节目数", "有效JSON数", "覆盖率"],
          ([field, n, ready, ratio(n, ready)] for field, n in counters.items() if field != "bytes"))
    for cell in book["统计汇总"]["B"]:
        if book["统计汇总"].cell(cell.row, 1).value.endswith("率"):
            cell.number_format = "0.00%"
    for cell in book["字段覆盖率"]["D"]:
        cell.number_format = "0.00%"
    atomic(root / "reports/summary.json", lambda tmp: tmp.write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"))
    atomic(root / "reports/results.xlsx", book.save)
    return summary


def run(root, url, token, *, retry_unmatched=False):
    titles = read_input(root / "input/titles.xlsx")
    for folder in ("download", "reports", "state", "log"):
        (root / folder).mkdir(parents=True, exist_ok=True)
    searches, outputs, counters = {}, {}, Counter()
    progress = Counter()
    failed = 0
    started = time.monotonic()
    with closing(sqlite3.connect(root / "state/progress.sqlite")) as db:
        init_db(db)
        # One owner per output directory. Exiting the process releases the SQLite lock.
        db.execute("PRAGMA locking_mode=EXCLUSIVE")
        db.execute("BEGIN EXCLUSIVE")
        db.commit()
        client = Client(url, token, db)
        try:
            for key in titles:
                cache_key = "raw-v2:" + key
                cached = db.execute("SELECT status, rows FROM searches WHERE key=?", (cache_key,)).fetchone()
                try:
                    if cached and not (retry_unmatched and cached[0] == "unmatched"):
                        status, rows = cached[0], json.loads(cached[1])
                    else:
                        if cached:
                            LOG.info("重新搜索未匹配剧名 %s", key)
                        response, _ = client.get("search", key)
                        status, rows = match(key, response)
                        db.execute("INSERT OR REPLACE INTO searches VALUES (?,?,?)",
                                   (cache_key, status, json.dumps(rows, ensure_ascii=False)))
                        db.commit()
                except RequestFailed as exc:
                    if cached:
                        # Let a normal resume retry this failure instead of reusing a stale miss.
                        db.execute("DELETE FROM searches WHERE key=? AND status='unmatched'", (cache_key,))
                        db.commit()
                    status, rows = "failed", str(exc)
                    LOG.warning("搜索失败 %s %s", key, exc)
                searches[key] = status, rows
                progress[status] += 1
                if status == "matched":
                    for sid, *_ in rows:
                        if sid in outputs:
                            continue
                        path = root / "download" / (sid + "_metadata.json")
                        try:
                            state, doc = save_series(client, sid, path)
                            counters["bytes"] += path.stat().st_size
                            for field, value in quality(doc).items():
                                counters[field] += int(value not in (None, "", [], {}))
                            outputs[sid] = state, ""
                            LOG.info("%s %s", sid, state)
                        except (RequestFailed, OSError) as exc:
                            failed += 1
                            outputs[sid] = "失败", str(exc)
                            LOG.warning("详情失败 %s %s", sid, exc)
                done = len(searches)
                elapsed = time.monotonic() - started
                LOG.info("%d/%d 匹配=%d 待审=%d 未匹配=%d 搜索失败=%d 有效JSON=%d 详情失败=%d "
                         "匹配率=%.1f%% 已用%.0fs 预计剩余%.0fs %s",
                         done, len(titles), progress["matched"], progress["candidates"], progress["unmatched"],
                         progress["failed"], len(outputs) - failed, failed, 100 * progress["matched"] / done,
                         elapsed, elapsed / done * (len(titles) - done), key)
        finally:
            summary = reports(root, db, titles, searches, outputs, counters, time.monotonic() - started)
    LOG.info("报表已保存 %s", root / "reports/results.xlsx")
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8080")
    parser.add_argument("--retry-unmatched", action="store_true", help="正常续跑，并重新搜索上次未匹配的剧名，保留人工待审")
    args = parser.parse_args()
    (ROOT / "log").mkdir(exist_ok=True)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[logging.StreamHandler(), logging.FileHandler(ROOT / "log/run.log", encoding="utf-8")])
    try:
        token = os.environ.get("HG_PYTHON_SERVICE_TOKEN", "")
        local = ROOT.parent / ".runtime/api-token"
        if not token and urlsplit(args.url).hostname in ("localhost", "127.0.0.1", "::1") and local.is_file():
            token = local.read_text(encoding="utf-8").strip()
        if not token or not re.fullmatch(r"[!-~]+", token):
            raise ValueError("请设置 HG_PYTHON_SERVICE_TOKEN")
        summary = run(ROOT, args.url, token, retry_unmatched=args.retry_unmatched)
        return int(bool(summary["搜索失败"] or summary["详情失败"]))
    except KeyboardInterrupt:
        LOG.warning("已中断，重新运行可继续")
        return 130
    except (RuntimeError, OSError, ValueError, sqlite3.Error) as exc:
        LOG.error("%s", exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
