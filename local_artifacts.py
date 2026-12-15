# SPDX-License-Identifier: GPL-3.0-only
import io
import json
import os
import re
import sqlite3
import stat
from contextlib import closing, contextmanager
from pathlib import Path
from urllib.parse import parse_qs


class ArtifactError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def source_from_id(series_id):
    for source, pattern in (
        ("hongguo", r"[0-9]{6,30}"),
        ("hema", r"hema:[0-9]{1,30}"),
        ("xifan", r"xifan:[A-Za-z0-9_-]{1,200}:[A-Za-z0-9_-]{1,200}"),
    ):
        if re.fullmatch(pattern, series_id):
            return source
    raise ArtifactError(400, "剧目 ID 无效")


def read_query(query):
    fields = parse_qs(query, keep_blank_values=True, max_num_fields=4)
    if any(len(values) != 1 for values in fields.values()):
        raise ArtifactError(400, "参数重复")
    return {key: values[0] for key, values in fields.items()}


class LocalArtifacts:
    def __init__(self, database, root):
        self.database_uri = Path(database).resolve().as_uri() + "?mode=ro"
        self.root = Path(root).resolve()

    def read_rows(self, source, series_id, episode_id=None, kind=None):
        try:
            with closing(sqlite3.connect(self.database_uri, uri=True, timeout=3)) as db:
                db.row_factory = sqlite3.Row
                sql = "SELECT * FROM artifacts WHERE source=? AND series_id=? AND status='ready'"
                if episode_id is None:
                    return db.execute(sql + " ORDER BY episode_index", (source, series_id)).fetchall()
                return db.execute(sql + " AND episode_id=? AND kind=?", (source, series_id, episode_id, kind)).fetchall()
        except sqlite3.Error as error:
            raise ArtifactError(503, "成品台账暂不可用") from error

    def list(self, query):
        params = read_query(query)
        if set(params) != {"source", "seriesId"} or source_from_id(params["seriesId"]) != params["source"]:
            raise ArtifactError(400, "请提供匹配的来源和剧目 ID")
        source, series_id = params["source"], params["seriesId"]
        episodes = {}
        series_ready = False
        series_collected_at = None
        flags = {"media": "mediaReady", "metadata": "metadataReady", "comments": "commentsReady", "danmaku": "danmakuReady"}
        direct_discussion = set()
        for row in self.read_rows(source, series_id):
            try:
                descriptor = self.open_verified(row)
            except ArtifactError:
                continue
            with os.fdopen(descriptor, "rb") as stream:
                vid, kind = row["episode_id"], row["kind"]
                collected_at = row["collected_at"] if "collected_at" in row.keys() else None
                if not vid:
                    if kind == "metadata":
                        series_ready = True
                        series_collected_at = collected_at
                    continue
                combined = None
                if self.is_combined(row):
                    try:
                        combined = self.legacy_document(stream)
                    except ArtifactError:
                        continue
                if kind not in flags:
                    continue
                episode = episodes.setdefault(vid, {"index": row["episode_index"], "episodeId": vid,
                                                     **dict.fromkeys(flags.values(), False),
                                                     "collectedAt": dict.fromkeys(flags)})
                episode[flags[kind]] = True
                episode["collectedAt"][kind] = collected_at
                if kind in ("comments", "danmaku"):
                    direct_discussion.add((vid, kind))
                if combined is not None:
                    for part in ("comments", "danmaku"):
                        if (vid, part) not in direct_discussion and self.legacy_part_ready(combined.get(part), part):
                            episode[flags[part]] = True
                            episode["collectedAt"][part] = collected_at
        return {"source": source, "seriesId": series_id, "seriesMetadataReady": series_ready,
                "seriesCollectedAt": {"metadata": series_collected_at}, "episodes": list(episodes.values())}

    @contextmanager
    def file(self, query):
        params = read_query(query)
        if set(params) - {"seriesId", "episodeId", "type"}:
            raise ArtifactError(400, "成品参数无效")
        series_id, vid, kind = params.get("seriesId", ""), params.get("episodeId", ""), params.get("type")
        source = source_from_id(series_id)
        if kind not in {"media", "metadata", "comments", "danmaku"} or (not vid and (kind != "metadata" or "episodeId" in params)):
            raise ArtifactError(400, "成品类型或分集 ID 无效")
        if vid:
            pattern = {
                "hongguo": r"[0-9]{6,30}",
                "hema": r"hema:[0-9]{1,30}:[0-9]{1,30}",
                "xifan": r"xifan(?::[A-Za-z0-9_-]{1,200}){3}",
            }[source]
            if not re.fullmatch(pattern, vid):
                raise ArtifactError(400, "分集 ID 无效")
            if source != "hongguo" and vid.rsplit(":", 1)[0] != series_id:
                raise ArtifactError(404, "分集不属于所传剧目")
        rows = self.read_rows(source, series_id, vid, kind)
        if kind in {"comments", "danmaku"}:
            rows += [row for row in self.read_rows(source, series_id, vid, "metadata") if self.is_combined(row)]
        for row in rows:
            try:
                descriptor = self.open_verified(row)
            except ArtifactError:
                continue
            with os.fdopen(descriptor, "rb") as stream:
                if vid and self.is_combined(row):
                    converted = self.legacy_content(stream, kind)
                    yield io.BytesIO(converted), len(converted), "application/json"
                else:
                    yield stream, row["size"], "video/mp4" if kind == "media" else "application/json"
                return
        raise ArtifactError(404, "成品未就绪或已下架")

    @staticmethod
    def is_combined(row):
        return row["kind"] == "metadata" and ("representation" not in row.keys() or row["representation"] == "legacy")

    @staticmethod
    def legacy_document(stream):
        try:
            data = json.load(stream)
            if not isinstance(data, dict) or data.get("kind") != "episode":
                raise ValueError()
        except ValueError as error:
            raise ArtifactError(404, "成品未就绪或无法读取") from error
        return data

    @staticmethod
    def legacy_part_ready(part, kind):
        if not isinstance(part, dict) or part.get("status") != "available":
            return False
        if kind == "comments":
            return part.get("source") == "official" and part.get("stop_reason") == "source_end"
        return not part.get("truncated") and part.get("stop_reason") in {"source_end", "timeline_end"}

    @classmethod
    def legacy_content(cls, stream, kind):
        data = cls.legacy_document(stream)
        if kind == "metadata":
            for part in ("comments", "danmaku"):
                data.pop(part, None)
        else:
            part = data.get(kind)
            if not cls.legacy_part_ready(part, kind):
                raise ArtifactError(404, "成品未就绪或无法读取")
            fields = ("schema_version", "series_id", "source", "episode_id", "index", "fetched_at")
            data = {**{field: data.get(field) for field in fields}, "kind": kind, kind: part}
        return json.dumps(data, ensure_ascii=False).encode("utf-8")

    def open_verified(self, row):
        parts = row["relative_path"].split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise ArtifactError(404, "成品路径不可用")
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
        directory = None
        file = None
        try:
            directory = os.open(self.root, flags)
            for part in parts[:-1]:
                child = os.open(part, flags, dir_fd=directory)
                os.close(directory)
                directory = child
            file = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            info = os.fstat(file)
            identity = json.loads(row["identity"])
            observed = {"device": str(info.st_dev), "inode": str(info.st_ino), "mtimeNs": str(info.st_mtime_ns)}
            if not stat.S_ISREG(info.st_mode) or info.st_size != row["size"] or observed != identity:
                raise ValueError("identity mismatch")
            result, file = file, None
            return result
        except (OSError, ValueError) as error:
            raise ArtifactError(404, "成品文件已变化或不可读") from error
        finally:
            if directory is not None:
                os.close(directory)
            if file is not None:
                os.close(file)
