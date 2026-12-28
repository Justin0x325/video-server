import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager, redirect_stdout
from io import StringIO
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socket import create_connection, socket, socketpair
from threading import Event, Thread
from unittest.mock import patch

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from local_artifacts import ArtifactError, LocalArtifacts
from python_service import Worker, create_server, wait_for_lookup
from scripts import test_api


JOB = "a" * 64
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

    def test_routes_use_internal_auth_and_only_forward_supported_endpoints(self):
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
                for route in ("/v1/health", "/v1/search?q=test&limit=100", "/v1/series?seriesId=123456",
                              "/v1/episode?seriesId=123456&episodeId=123457",
                              "/v1/rankings?ranking=hot-real-drama", "/v1/categories?source=xifan",
                              "/v1/download-jobs?limit=10&offset=18", f"/v1/download-jobs/{JOB}?offset=10&limit=5"):
                    status, _, body = request("GET", route)
                    self.assertEqual(status, 200)
                    self.assertEqual(json.loads(body)["path"], route)
                    self.assertEqual(json.loads(body)["auth"], "Bearer worker-test")
                for route in ("/v1/download-jobs", "/v1/update-jobs"):
                    payload = '{"items":[{"source":"hongguo","seriesId":"123456","types":["media","metadata"],"metadataScope":"episodes"}]}'
                    status, headers, body = request("POST", route, body=payload, extra={"Idempotency-Key": "test-key"})
                    self.assertEqual(status, 202)
                    self.assertEqual(headers["Location"], f"/v1/download-jobs/{JOB}")
                    self.assertEqual(json.loads(body)["body"], payload)
                    self.assertEqual(json.loads(body)["key"], "test-key")
                    self.assertEqual(request("POST", route, body="x" * (256 * 1024 + 1))[0], 413)
                for route in ("/v1/series/metadata", "/v1/episode/metadata", "/v1/category-page",
                              f"/v1/download-jobs/{JOB}/series", f"/v1/download-jobs/{JOB}/files/video"):
                    self.assertEqual(request("GET", route)[0], 404)
                for route in ("/v1/category-download-jobs", *(f"/v1/download-jobs/{JOB}/{action}" for action in
                              ("continue", "retry", "pause", "resume", "cancel", "check-update", "apply-update"))):
                    status, _, body = request("POST", route, body="{}")
                    self.assertEqual(status, 404)
                    self.assertEqual(set(json.loads(body)), {"code", "message"})

    def test_worker_unavailable_returns_json_502(self):
        with running(create_server(("127.0.0.1", 0), "front-test", Worker(0, "worker-test"))) as port:
            connection = HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                connection.request("GET", "/v1/categories", headers={"Authorization": "Bearer front-test"})
                with connection.getresponse() as response:
                    self.assertEqual(response.status, 502)
                    self.assertEqual(json.load(response)["code"], "WORKER_UNAVAILABLE")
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
                    relative_path TEXT, size INTEGER, identity TEXT, status TEXT, collected_at TEXT
                )""")
                db.execute("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           ("hongguo", sid, episode_id, "media", 1, str(media.relative_to(root)), len(VIDEO),
                            identity, "ready", "2026-12-15T08:00:00Z"))
                db.execute("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           ("hongguo", sid, episode_id, "metadata", 1, "pending.json", 0, "{}", "deleting", None))
                series_file = root / "series.json"
                series_file.write_text(json.dumps({"kind": "series", "source": "hongguo", "series_id": sid,
                                                   "schema_version": 2, "public": {"status": "available"},
                                                   "novel": {"book_id": "7621200213801176126", "title": "测试原著"},
                                                   "recommendations": {"show_type": 160, "items": [{"id": "123456"}]},
                                                   "related_works": {"seasons": [{"series_id": sid, "index": 1}]},
                                                   "album": {"id": "456789", "seasons": [{"series_id": sid}]},
                                                   "episodes": [{"episode_id": episode_id, "index": 1}]}))
                series_info = series_file.stat()
                series_identity = json.dumps({"device": str(series_info.st_dev), "inode": str(series_info.st_ino),
                                              "mtimeNs": str(series_info.st_mtime_ns)})
                db.execute("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           ("hongguo", sid, "", "metadata", None, "series.json", series_info.st_size,
                            series_identity, "ready", "2026-12-15T08:10:00Z"))
                db.commit()
                artifacts = LocalArtifacts(database, root)
                library = artifacts.list(f"source=hongguo&seriesId={sid}")
                self.assertEqual(library["metadata"], {"available": True, "collectedAt": "2026-12-15T08:10:00Z"})
                self.assertEqual(library["episodes"][0]["media"], {"available": True, "collectedAt": "2026-12-15T08:00:00Z"})
                self.assertEqual(library["episodes"][0]["metadata"], {"available": False, "collectedAt": None})
                with running(create_server(("127.0.0.1", 0), "front-test", Worker(0, "worker-test"), artifacts)) as port:
                    base = ["--url", f"http://127.0.0.1:{port}"]
                    with patch.dict("os.environ", {"HG_PYTHON_SERVICE_TOKEN": "front-test"}), redirect_stdout(StringIO()):
                        self.assertEqual(test_api.main([*base, "--endpoint", "artifact-series", "--query", "source=hongguo",
                                                       "--query", f"seriesId={sid}"]), 0)
                    downloaded = root / "saved.mp4"
                    with patch.dict("os.environ", {"HG_PYTHON_SERVICE_TOKEN": "front-test"}), \
                            patch("builtins.input", side_effect=["11", sid, "", "12", "", episode_id, "", str(downloaded), "0"]), \
                            redirect_stdout(StringIO()) as output:
                        self.assertEqual(test_api.main(base), 0)
                    self.assertIn('"available": true', output.getvalue())
                    self.assertIn('"available": false', output.getvalue())
                    self.assertIn("已保存", output.getvalue())
                    self.assertNotIn("front-test", output.getvalue())
                    self.assertEqual(downloaded.read_bytes(), VIDEO)
                    query = ["--query", "source=hongguo", "--query", f"seriesId={sid}", "--query", f"episodeId={episode_id}"]
                    single = [*base, "--endpoint", "artifact-media", *query]
                    with patch.dict("os.environ", {"HG_PYTHON_SERVICE_TOKEN": "front-test"}), redirect_stdout(StringIO()):
                        self.assertEqual(test_api.main([*single, "--output", str(downloaded)]), 1)
                    media.unlink()
                    media.symlink_to(downloaded)
                    self.assertEqual(artifacts.list(f"source=hongguo&seriesId={sid}"), library)
                    with patch.dict("os.environ", {"HG_PYTHON_SERVICE_TOKEN": "front-test"}), redirect_stdout(StringIO()):
                        self.assertEqual(test_api.main([*single, "--expect", "404"]), 0)
                        self.assertEqual(test_api.main(single), 1)
                        self.assertEqual(test_api.main([*base, "--endpoint", "artifacts", "--expect", "400"]), 0)
                    db.execute("UPDATE artifacts SET status='deleted' WHERE kind='media'")
                    db.commit()
                    with patch.dict("os.environ", {"HG_PYTHON_SERVICE_TOKEN": "front-test"}), redirect_stdout(StringIO()) as output:
                        self.assertEqual(test_api.main([*base, "--endpoint", "artifacts", "--query", "source=hongguo",
                                                       "--query", f"seriesId={sid}"]), 0)
                    self.assertIn('"episodes": []', output.getvalue())

    def test_artifact_failure_logs_distinguish_causes_without_sensitive_data(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "state.sqlite"
            file = Path(directory) / "private.mp4"
            with sqlite3.connect(database) as db:
                db.execute("""CREATE TABLE artifacts (source TEXT, series_id TEXT, episode_id TEXT, kind TEXT,
                            relative_path TEXT, size INTEGER, identity TEXT, status TEXT)""")
                db.execute("INSERT INTO artifacts VALUES ('hongguo','123456','123457','media',?,1,'{}','ready')",
                           (file.name,))
            server = create_server(("127.0.0.1", 0), "front-secret", Worker(0, "worker-secret"),
                                   LocalArtifacts(database, directory))
            with running(server) as port, self.assertLogs("python_service", level="WARNING") as logs:
                def request(kind, status=404):
                    client = HTTPConnection("127.0.0.1", port, timeout=3)
                    try:
                        client.request("GET", "/v1/artifacts/file?source=hongguo&seriesId=123456&episodeId=123457&type=" + kind,
                                       headers={"Authorization": "Bearer front-secret"})
                        response = client.getresponse()
                        self.assertEqual(response.status, status)
                        return response.read()
                    finally:
                        client.close()

                expected = request("comments")
                self.assertEqual(request("media"), expected)
                file.write_bytes(b"private-content")
                self.assertEqual(request("media"), expected)
                with patch("local_artifacts.os.open", side_effect=PermissionError("private-path")):
                    self.assertEqual(request("media"), expected)
                request("media&token=query-secret", 400)
            events = [json.loads(record.getMessage()) for record in logs.records]
            self.assertEqual([e["reason"] for e in events[:4]],
                             ["artifact_not_ready", "file_missing", "identity_mismatch", "permission_denied"])
            for event in events[:4]:
                self.assertEqual(event["route"], "/v1/artifacts/file")
                self.assertEqual(event["status"], 404)
                self.assertTrue(event["time"].endswith("Z"))
                self.assertEqual((event["source"], event["seriesId"], event["episodeId"]), ("hongguo", "123456", "123457"))
            self.assertEqual(events[1]["type"], "media")
            self.assertEqual(events[4]["status"], 400)
            for sensitive in ("secret", "private", directory, "Authorization"):
                self.assertNotIn(sensitive, str(logs.output))

    def test_artifact_list_reads_only_ready_ledger_entries_without_opening_files(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "state.sqlite"
            with sqlite3.connect(database) as db:
                db.execute("""CREATE TABLE artifacts (source TEXT, series_id TEXT, episode_id TEXT, kind TEXT,
                            episode_index INTEGER, status TEXT, collected_at TEXT)""")
                db.executemany("INSERT INTO artifacts VALUES ('hongguo', '123456', ?, ?, ?, ?, NULL)", [
                    ("", "metadata", None, "ready"), ("123458", "comments", 2, "ready"),
                    ("123457", "media", 1, "ready"), ("123457", "danmaku", 1, "partial"),
                    ("123459", "media", 3, "invalid"), ("123460", "metadata", 4, "deleted"),
                ])
            artifacts = LocalArtifacts(database, directory)
            with patch("local_artifacts.os.open", side_effect=AssertionError("opened an artifact")), \
                    patch("local_artifacts.json.load", side_effect=AssertionError("parsed a sidecar")):
                result = artifacts.list("source=hongguo&seriesId=123456")
            self.assertTrue(result["metadata"]["available"])
            self.assertEqual([row["index"] for row in result["episodes"]], [1, 2])
            self.assertFalse(result["episodes"][0]["danmaku"]["available"])
            self.assertTrue(result["episodes"][1]["comments"]["available"])

    def test_metadata_replacement_serves_verified_backup_until_sqlite_commit(self):
        sid, vid = "7609630308928867352", "7609630308928867353"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            database = root / "download-state.sqlite"
            canonical = root / "comments.json"
            backup = root / ".hg-metadata-abcd.tmp.previous"
            original = {"kind": "comments", "source": "hongguo", "series_id": sid, "episode_id": vid,
                        "comments": {"status": "available", "source": "official", "stop_reason": "source_end", "items": []}}
            updated = {**original, "comments": {**original["comments"], "items": [{"id": "new"}]}}
            canonical.write_text(json.dumps(original))
            backup.hardlink_to(canonical)
            replacement = root / "replacement.json"
            replacement.write_text(json.dumps(updated))
            replacement.replace(canonical)

            def fingerprint(path):
                info = path.stat()
                return {"size": info.st_size, "identity": {"device": str(info.st_dev), "inode": str(info.st_ino),
                                                           "mtimeNs": str(info.st_mtime_ns)}}

            old = fingerprint(backup)
            receipt = {"relativePath": canonical.name, "backup": backup.name, "previous": old}
            with sqlite3.connect(database) as db:
                db.executescript("""
                    CREATE TABLE artifacts (source TEXT, series_id TEXT, episode_id TEXT, kind TEXT,
                        episode_index INTEGER, relative_path TEXT, size INTEGER, identity TEXT, status TEXT, collected_at TEXT);
                    CREATE TABLE output_metadata (batch TEXT, series TEXT, episode TEXT, payload TEXT);
                    CREATE TABLE output_checkpoints (batch TEXT, series TEXT, episode TEXT, part TEXT, payload TEXT);
                """)
                db.execute("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           ("hongguo", sid, vid, "comments", 1, canonical.name, old["size"], json.dumps(old["identity"], separators=(",", ":")),
                            "ready", "2026-12-15T08:00:00Z"))
                db.execute("INSERT INTO output_metadata VALUES (?, ?, ?, ?)", ("refresh", sid, vid, '{"source":"hongguo"}'))
                db.execute("INSERT INTO output_checkpoints VALUES (?, ?, ?, ?, ?)",
                           ("refresh", sid, vid, "comments:publication", json.dumps(receipt)))
                db.commit()
                artifacts = LocalArtifacts(database, root)
                query = f"source=hongguo&seriesId={sid}"
                file_query = f"{query}&episodeId={vid}&type=comments"
                with running(create_server(("127.0.0.1", 0), "front-test", Worker(0, "worker-test"), artifacts)) as port:
                    def get(path):
                        connection = HTTPConnection("127.0.0.1", port, timeout=3)
                        try:
                            connection.request("GET", path, headers={"Authorization": "Bearer front-test"})
                            response = connection.getresponse()
                            return response.status, json.loads(response.read())
                        finally:
                            connection.close()

                    self.assertEqual(get(f"/v1/artifacts/file?{file_query}"), (200, original))
                    status, result = get(f"/v1/artifacts?{query}")
                    self.assertEqual(status, 200)
                    self.assertEqual(result["episodes"][0]["comments"],
                                     {"available": True, "collectedAt": "2026-12-15T08:00:00Z"})
                    db.execute("UPDATE output_checkpoints SET payload=json_set(payload, '$.backup', ?)", (canonical.name,))
                    db.commit()
                    self.assertEqual(get(f"/v1/artifacts/file?{file_query}")[0], 404)
                    new = fingerprint(canonical)
                    db.execute("UPDATE artifacts SET size=?, identity=?, collected_at=?",
                               (new["size"], json.dumps(new["identity"]), "2026-12-15T08:10:00Z"))
                    db.commit()
                    backup.unlink()
                    self.assertEqual(get(f"/v1/artifacts/file?{file_query}"), (200, updated))

    def test_file_endpoint_streams_ready_json_without_parsing_business_fields(self):
        sid, vid = "7609630308928867352", "7609630308928867353"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            database = root / "download-state.sqlite"
            with sqlite3.connect(database) as db:
                db.execute("""CREATE TABLE artifacts (source TEXT, series_id TEXT, episode_id TEXT, kind TEXT,
                    episode_index INTEGER, relative_path TEXT, size INTEGER, identity TEXT, status TEXT, collected_at TEXT)""")
                rows = [("metadata", ""), ("metadata", vid), ("comments", vid), ("danmaku", vid), ("metadata", "v1_AbCdEfGh1234")]
                for kind, episode in rows:
                    file = root / f"{episode}_{kind}.json"
                    file.write_text(json.dumps({"kind": kind, "episode_id": episode, "payload": "a" * 70000}, indent=2))
                    info = file.stat()
                    identity = json.dumps({"device": str(info.st_dev), "inode": str(info.st_ino), "mtimeNs": str(info.st_mtime_ns)})
                    db.execute("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                               ("hongguo", sid, episode, kind, 1, file.name, info.st_size, identity, "ready", None))
            artifacts = LocalArtifacts(database, root)
            query = f"source=hongguo&seriesId={sid}"
            result = artifacts.list(query)
            self.assertTrue(result["metadata"]["available"])
            self.assertTrue(result["episodes"][0]["comments"]["available"])
            self.assertTrue(result["episodes"][0]["danmaku"]["available"])
            with running(create_server(("127.0.0.1", 0), "front-test", Worker(0, "worker-test"), artifacts)) as port:
                for kind, episode in rows:
                    params = f"&type={kind}" + (f"&episodeId={episode}" if episode else "")
                    client = HTTPConnection("127.0.0.1", port, timeout=3)
                    try:
                        with patch("local_artifacts.json.load", side_effect=AssertionError("unexpected JSON parse")):
                            client.request("GET", f"/v1/artifacts/file?{query}{params}", headers={"Authorization": "Bearer front-test"})
                            response = client.getresponse()
                            self.assertEqual(response.status, 200)
                            self.assertEqual(response.getheader("Content-Type"), "application/json")
                            self.assertEqual(response.read(), (root / f"{episode}_{kind}.json").read_bytes())
                    finally:
                        client.close()
            with sqlite3.connect(database) as db:
                db.execute("UPDATE artifacts SET status='partial' WHERE kind='comments'")
            with self.assertRaises(ArtifactError), artifacts.file(f"{query}&episodeId={vid}&type=comments"):
                self.fail("partial artifact served")

    def test_migrated_metadata_is_served_as_independent_files(self):
        sid, vid = "7609630308928867352", "7609630308928867353"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            database = root / "download-state.sqlite"
            name = f"1_{vid}_metadata.json"
            content = json.dumps({
                "kind": "episode", "schema_version": 2, "source": "hongguo", "series_id": sid,
                "episode_id": vid, "index": 1, "public": {"status": "available"},
                "comments": {"source": "official", "status": "available", "stop_reason": "source_end", "items": []},
                "danmaku": {"status": "available", "truncated": False, "stop_reason": "timeline_end", "items": []},
            }).encode()
            file = root / name
            file.write_bytes(content)
            info = file.stat()
            identity = json.dumps({"device": str(info.st_dev), "inode": str(info.st_ino), "mtimeNs": str(info.st_mtime_ns)})
            with sqlite3.connect(database) as db:
                db.execute("""CREATE TABLE artifacts (source TEXT, series_id TEXT, episode_id TEXT, kind TEXT,
                    episode_index INTEGER, relative_path TEXT, size INTEGER, identity TEXT, status TEXT, representation TEXT DEFAULT 'legacy',
                    PRIMARY KEY(source, series_id, episode_id, kind))""")
                db.execute("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           ("hongguo", sid, vid, "metadata", 1, name, len(content), identity, "ready", "legacy"))
            artifacts = LocalArtifacts(database, root)
            query = f"source=hongguo&seriesId={sid}"
            self.assertEqual(artifacts.list(query)["episodes"][0]["metadata"], {"available": True, "collectedAt": None})
            cmd = ["node", "scripts/migrations/split-legacy-metadata.js", "--data-dir", str(root), "--output-dir", str(root)]
            result = subprocess.run(cmd, cwd=PROJECT_ROOT, check=True, capture_output=True, text=True)
            self.assertEqual(json.loads(result.stdout)["artifacts"], 3)
            with running(create_server(("127.0.0.1", 0), "front-test", Worker(0, "worker-test"), artifacts)) as port:
                for endpoint in ("artifact-episode", "artifact-comments", "artifact-danmaku"):
                    with self.subTest(endpoint=endpoint), patch.dict("os.environ", {"HG_PYTHON_SERVICE_TOKEN": "front-test"}), redirect_stdout(StringIO()):
                        self.assertEqual(test_api.main(["--url", f"http://127.0.0.1:{port}", "--endpoint", endpoint,
                                                       "--query", "source=hongguo", "--query", f"seriesId={sid}", "--query", f"episodeId={vid}"]), 0)
            self.assertEqual((root / ".metadata-migration-backup" / name).read_bytes(), content)
            self.assertNotIn("comments", json.loads(file.read_bytes()))
            episode = artifacts.list(f"source=hongguo&seriesId={sid}")["episodes"][0]
            self.assertTrue(episode["comments"]["available"])
            self.assertTrue(all(episode[kind]["collectedAt"] is None for kind in ("media", "metadata", "comments", "danmaku")))
            file.write_bytes(b"broken JSON")
            remaining = artifacts.list(query)["episodes"][0]
            self.assertTrue(remaining["metadata"]["available"])
            with self.assertRaises(ArtifactError), artifacts.file(f"{query}&episodeId={vid}&type=metadata"):
                self.fail("damaged file served")
            self.assertTrue(remaining["comments"]["available"])
            self.assertTrue(remaining["danmaku"]["available"])


class ApiConsoleTest(unittest.TestCase):
    def test_series_groups_reference_unique_programmes(self):
        endpoint = test_api.BY_NAME["series"]
        members = [{"series_id": "123456", "index": 1}]
        rows = [{"series_id": "123456"}, {"series_id": "234567"}]
        data = {"kind": "series", "series_id": "123456", "schema_version": 2, "episodes": [],
                "related_works": {"seasons": rows, "groups": [{"id": "111", "members": members}]}}
        query = {"seriesId": "123456"}
        test_api.json_checks(endpoint, data, query, None)
        members.append({"series_id": "999999"})
        with self.assertRaisesRegex(ValueError, "分组成员无效"):
            test_api.json_checks(endpoint, data, query, None)
        members.pop()
        rows.append(rows[0])
        with self.assertRaisesRegex(ValueError, "重复节目"):
            test_api.json_checks(endpoint, data, query, None)

    def test_single_command_shows_proxy_route_and_expected_auth_failure(self):
        with running(create_server(("127.0.0.1", 0), "front-test", Worker(0, "worker-test"))) as port:
            with redirect_stdout(StringIO()) as output:
                result = test_api.main(["--url", f"http://127.0.0.1:{port}/hg/v1", "--endpoint", "search",
                                        "--query", "q=测试 剧", "--query", "limit=5", "--without-token", "--expect", "401"])
        self.assertEqual(result, 0)
        self.assertIn("/hg/v1/search?q=%E6%B5%8B%E8%AF%95+%E5%89%A7&limit=5", output.getvalue())
        self.assertIn("HTTP 401", output.getvalue())

    def test_menu_submits_only_selected_endpoint_and_requires_confirmation(self):
        sid = "7609630308928867352"
        items = [{"source": "hongguo", "seriesId": sid, "types": ["media"]},
                 {"source": "xifan", "seriesId": "xifan:test:drama", "types": ["metadata"]}]
        prompts = ["7", json.dumps(items)]
        with patch("builtins.input", side_effect=[*prompts, "n", *prompts, "y", "test-key", "0"]), \
                patch.object(test_api.Client, "send", return_value={"batchId": JOB}) as send, redirect_stdout(StringIO()):
            self.assertEqual(test_api.main(["--url", "http://127.0.0.1:1"]), 0)
        endpoint, query, body, job_id, key = send.call_args.args
        self.assertEqual(send.call_count, 1)
        self.assertEqual(endpoint.name, "submit-job")
        self.assertEqual(query, [])
        self.assertEqual(json.loads(body), {"items": items})
        self.assertIsNone(job_id)
        self.assertEqual(key, "test-key")

    def test_update_submission_uses_the_same_items_contract_and_remembers_the_batch(self):
        items = [{"source": "hongguo", "seriesId": "123456", "types": ["comments", "metadata"], "metadataScope": "series"}]
        prompts = ["8", json.dumps(items), "y", "update-key", "9", "", "0", "5", "0"]
        with patch("builtins.input", side_effect=prompts), redirect_stdout(StringIO()), \
                patch.object(test_api.Client, "send", side_effect=[{"batchId": JOB}, {"batchId": JOB}]) as send:
            self.assertEqual(test_api.main([]), 0)
        update, job = [call.args for call in send.call_args_list]
        self.assertEqual((update[0].name, update[4]), ("update-job", "update-key"))
        self.assertEqual(json.loads(update[2]), {"items": items})
        self.assertEqual((job[0].name, job[3]), ("job", JOB))
        self.assertEqual(dict(job[1]), {"offset": "0", "limit": "5"})


class RankScriptTest(unittest.TestCase):
    def test_restart_reuses_frozen_ranking_items_and_key(self):
        from scripts import download_hot_rankings as ranks

        class Api:
            def __init__(self):
                self.calls = []

            def request(self, method, route, body=None, key=None, **query):
                self.calls.append((method, route, body, key, query))
                if method == "GET":
                    sid = str(123456 + len(self.calls))
                    return {"results": [{"source": "hongguo", "seriesId": sid, "title": "Fixture"}]}
                return {"batchId": key.split(":")[-1], "operation": "download", "reused": True}

        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "subjects.json"
            api = Api()
            first = ranks.submit_rankings(api, "same", manifest)
            previous = [call for call in api.calls if call[0] == "POST"]
            api.calls.clear()
            self.assertEqual(ranks.submit_rankings(api, "same", manifest), first)
            self.assertEqual(api.calls, previous)
            self.assertEqual(len(previous), 4)
            for _, route, body, key, _ in previous:
                self.assertEqual(route, "download-jobs")
                self.assertTrue(key.startswith("hot-rank:v2:same:"))
                self.assertEqual(set(body["items"][0]["types"]), {"media", "metadata", "comments", "danmaku"})


if __name__ == "__main__":
    unittest.main()
