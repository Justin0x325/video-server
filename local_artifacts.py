# SPDX-License-Identifier: GPL-3.0-only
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
        for row in self.read_rows(source, series_id):
            vid = row["episode_id"]
            if not vid:
                series_ready = row["kind"] == "metadata"
                continue
            episode = episodes.setdefault(vid, {
                "index": row["episode_index"], "episodeId": vid, "mediaReady": False, "metadataReady": False,
            })
            episode["mediaReady" if row["kind"] == "media" else "metadataReady"] = True
        return {"source": source, "seriesId": series_id, "seriesMetadataReady": series_ready, "episodes": list(episodes.values())}

    @contextmanager
    def file(self, query):
        params = read_query(query)
        if set(params) - {"seriesId", "episodeId", "type"}:
            raise ArtifactError(400, "成品参数无效")
        series_id, vid, kind = params.get("seriesId", ""), params.get("episodeId", ""), params.get("type")
        source = source_from_id(series_id)
        if kind not in {"media", "metadata"} or (not vid and (kind == "media" or "episodeId" in params)):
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
        if not rows:
            raise ArtifactError(404, "成品未就绪或已下架")
        row = rows[0]
        descriptor = self.open_verified(row)
        with os.fdopen(descriptor, "rb") as stream:
            yield stream, row["size"], "video/mp4" if kind == "media" else "application/json"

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
