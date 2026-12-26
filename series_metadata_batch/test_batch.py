import json
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from openpyxl import Workbook, load_workbook

import run as batch


def results(*names):
    return {"partial": False, "results": [
        {"source": "hongguo", "seriesId": str(7710503618658454553 + i), "title": name, "total": 1}
        for i, name in enumerate(names)]}


def doc(sid):
    return {"kind": "series", "source": "hongguo", "series_id": sid, "schema_version": 2,
            "public": {"status": "available", "rating": 0}, "episodes": [{"episode_id": "123456"}],
            "fetched_at": "2026-01-01T00:00:00Z", "listed_episodes": 1, "novel": None,
            "related_works": None, "recommendations": {"items": []}}


class BatchTest(unittest.TestCase):
    def test_atomic_cleanup_without_missing_ok(self):
        unlink = Path.unlink
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "summary.json"
            with patch.object(Path, "unlink", lambda path: unlink(path)):
                batch.atomic(dest, lambda path: path.write_bytes(b"{}"))
                with self.assertRaisesRegex(OSError, "write failed"):
                    batch.atomic(dest, lambda path: self.fail_write(path))
            self.assertEqual(dest.read_bytes(), b"{}")
            self.assertEqual(list(dest.parent.iterdir()), [dest])

    @staticmethod
    def fail_write(path):
        path.write_bytes(b"{")
        raise OSError("write failed")

    def test_matching(self):
        self.assertEqual(batch.normalize(" 《Ａb，剧！第一季》 "), "ab剧第一季")
        status, rows = batch.match("初见玫瑰", results("初见玫瑰第一季", "再见玫瑰", "初见玫瑰2", "初见玫瑰3"))
        self.assertEqual(status, "candidates")
        self.assertEqual([r[3] for r in rows], [3, 4, 2])
        self.assertEqual(batch.match("初见玫瑰", results("天空")), ("unmatched", []))
        self.assertEqual(batch.match("初见玫瑰", results()), ("unmatched", []))
        self.assertEqual(batch.match("abcde", results("abcxy"))[0], "candidates")
        self.assertEqual(batch.match("a", {"results": []}), ("unmatched", []))
        with self.assertRaises(batch.RequestFailed):
            batch.match("a", dict(results("a"), partial=True))

    def test_original_title_priority(self):
        status, rows = batch.match("你好，世界", results("你好世界", "你好，世界", "你好，世界"))
        self.assertEqual((status, [r[3] for r in rows]), ("matched", [2, 3]))
        status, rows = batch.match("你好，世界", results("你好世界", "你好, 世界"))
        self.assertEqual((status, [r[3] for r in rows]), ("matched", [1, 2]))

    def test_api_pacing_retry_reports_and_resume(self):
        clock = [1700000000]
        requests = []
        raw = {}
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                url = urlsplit(self.path)
                q = parse_qs(url.query)
                requests.append((url.path, q, clock[0], self.headers.get("Authorization")))
                if len(requests) == 1:
                    self.send_response(429)
                    self.send_header("Retry-After", "5")
                    self.end_headers()
                    return
                if url.path == "/v1/search":
                    data = {"剧，名Ａ": results("剧名A", "剧名（A）"), "初见玫瑰": results("再见玫瑰"),
                            "未知": results()}[q["q"][0]]
                    body = json.dumps(data).encode()
                else:
                    sid = q["seriesId"][0]
                    body = raw[sid] = json.dumps(doc(sid), indent=4).encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

        def sleep(seconds):
            clock[0] += seconds

        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        with tempfile.TemporaryDirectory() as tmp:
            Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
            root = Path(tmp)
            (root / "input").mkdir()
            wb = Workbook()
            for row in [["内部ID", "剧名"], ["00001", " 剧，名Ａ "], ["=内部", "剧，名Ａ"],
                        [None, None], ["x", "初见玫瑰"], ["y", "未知"]]:
                wb.active.append(row)
                if row[0] == "=内部":
                    wb.active["A3"].data_type = "s"
            wb.save(root / "input/titles.xlsx")
            with patch.object(batch.time, "monotonic", lambda: clock[0]), \
                    patch.object(batch.time, "time", lambda: clock[0]), patch.object(batch.time, "sleep", sleep):
                def execute():
                    return batch.run(root, f"http://127.0.0.1:{server.server_port}", "fixture")
                summary = execute()
                self.assertEqual([summary[k] for k in ("输入行数", "去重剧名", "匹配成功", "人工待审", "前10条未匹配",
                                                      "唯一节目ID", "本次新下载", "搜索累计429")], [4, 3, 1, 1, 1, 2, 2, 1])
                searches = [r for r in requests if r[0] == "/v1/search"]
                self.assertEqual([r[2] - searches[0][2] for r in searches], [0, 5, 7, 9])
                self.assertEqual([r[1]["q"][0] for r in searches], ["剧，名Ａ", "剧，名Ａ", "初见玫瑰", "未知"])
                self.assertTrue(all(r[1]["limit"] == ["10"] and "maxPages" not in r[1] for r in searches))
                self.assertTrue(all(r[3] == "Bearer fixture" for r in requests))
                self.assertNotIn("00001", str(requests))
                self.assertEqual(len(requests), 6)
                for sid, body in raw.items():
                    file = root / "download" / (sid + "_metadata.json")
                    self.assertEqual(file.read_bytes(), body)
                book = load_workbook(root / "reports/results.xlsx")
                self.assertEqual(book["匹配成功"].max_row, 5)
                self.assertEqual(book["匹配成功"]["A2"].value, "00001")
                self.assertEqual(book["匹配成功"]["D2"].value, "7710503618658454553")
                self.assertEqual(book["匹配成功"]["A4"].data_type, "s")
                self.assertEqual(book["人工待审"].max_row, 2)
                self.assertEqual(dict((x[0], x[1]) for x in book["字段覆盖率"].values)["评分"], 2)
                book.close()
                self.assertEqual(execute()["已存在跳过"], 2)
                self.assertEqual(len(requests), 6)
                file.unlink()
                self.assertEqual(execute()["本次新下载"], 1)
                self.assertEqual(len(requests), 7)

    def test_retry_unmatched_preserves_review_and_success_and_resumes_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "input").mkdir()
            wb = Workbook()
            for row in enumerate(["成功", "初见玫瑰", "未命中", "未命中", "暂时空"], 1):
                wb.active.append(row)
            wb.save(root / "input/titles.xlsx")
            args = root, "http://127.0.0.1", "fixture"
            sid = results("成功")["results"][0]["seriesId"]
            new = results("不相关", "未命中")
            other = new["results"][1]["seriesId"]
            def reply(data):
                return data, json.dumps(data).encode()
            with patch.object(batch.Client, "get", side_effect=[
                    reply(results("成功")), reply(doc(sid)), reply(results("再见玫瑰")),
                    reply(results()), reply(results())]):
                self.assertEqual(batch.run(*args)["前10条未匹配"], 2)
            with patch.object(batch.Client, "get", side_effect=[
                    reply(new), reply(doc(other)), batch.RequestFailed("HTTP 502")]) as get:
                report = batch.run(*args, retry_unmatched=True)
                self.assertEqual([c.args for c in get.call_args_list],
                                 [("search", "未命中"), ("series", other), ("search", "暂时空")])
                self.assertEqual([report[k] for k in ("匹配成功", "人工待审", "搜索失败", "已存在跳过")], [2, 1, 1, 1])
            with patch.object(batch.Client, "get", return_value=reply(results())) as get:
                self.assertEqual(batch.run(*args)["前10条未匹配"], 1)
                get.assert_called_once_with("search", "暂时空")
            with patch.object(batch.Client, "get") as get:
                batch.run(*args)
                get.assert_not_called()

    def test_foreign_file_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "series.json"
            original = json.dumps(doc("123456"))
            path.write_text(original)
            with self.assertRaises(batch.RequestFailed):
                batch.save_series(None, "654321", path)
            self.assertEqual(path.read_text(), original)

    def test_interrupt_and_failed_detail_resume_without_search(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "input").mkdir()
            wb = Workbook()
            wb.active.append(["001", "测试"])
            wb.save(root / "input/titles.xlsx")
            sid = results("测试")["results"][0]["seriesId"]
            responses = [(results("测试"), b""), KeyboardInterrupt(),
                         (doc("999999"), b"{}"), (doc(sid), json.dumps(doc(sid)).encode())]
            with patch.object(batch.Client, "get", side_effect=responses) as get:
                args = root, "http://127.0.0.1", "fixture"
                with self.assertRaises(KeyboardInterrupt):
                    batch.run(*args)
                self.assertEqual(json.loads((root / "reports/summary.json").read_text(encoding="utf-8"))["待下载"], 1)
                self.assertEqual(batch.run(*args)["详情失败"], 1)
                self.assertFalse(list((root / "download").glob("*.json")))
                self.assertEqual(batch.run(*args)["有效JSON数"], 1)
                self.assertEqual([call.args[0] for call in get.call_args_list], ["search", "series", "series", "series"])


if __name__ == "__main__":
    unittest.main()
