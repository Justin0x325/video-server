# SPDX-License-Identifier: GPL-3.0-only
import json
import os
import re
import sqlite3
import stat
from datetime import datetime, timezone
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


KINDS = ("media", "metadata", "comments", "danmaku")


def availability(available=False, collected_at=None):
    if collected_at:
        try:
            parsed = datetime.fromisoformat(collected_at.replace("Z", "+00:00"))
            collected_at = parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if parsed.tzinfo else None
        except (ValueError, OverflowError):
            collected_at = None
    return {"available": available, "collectedAt": collected_at}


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
        series_metadata = availability()
        for row in self.read_rows(source, series_id):
            try:
                descriptor, row = self.open_available(row)
            except ArtifactError:
                continue
            with os.fdopen(descriptor, "rb") as stream:
                vid, kind = row["episode_id"], row["kind"]
                collected_at = row["collected_at"] if "collected_at" in row.keys() else None
                if kind not in KINDS or (kind != "media" and not self.is_complete_metadata(stream, row)):
                    continue
                if not vid:
                    if kind == "metadata":
                        series_metadata = availability(True, collected_at)
                    continue
                episode = episodes.setdefault(vid, {"index": row["episode_index"], "episodeId": vid,
                                                    **{key: availability() for key in KINDS}})
                episode[kind] = availability(True, collected_at)
        return {"source": source, "seriesId": series_id, "metadata": series_metadata, "episodes": list(episodes.values())}

    @contextmanager
    def file(self, query):
        params = read_query(query)
        if set(params) - {"source", "seriesId", "episodeId", "type"}:
            raise ArtifactError(400, "成品参数无效")
        series_id, vid, kind = params.get("seriesId", ""), params.get("episodeId", ""), params.get("type")
        source = source_from_id(series_id)
        if params.get("source") != source:
            raise ArtifactError(400, "请提供匹配的来源和剧目 ID")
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
        for row in rows:
            try:
                descriptor, row = self.open_available(row)
            except ArtifactError:
                continue
            with os.fdopen(descriptor, "rb") as stream:
                if kind != "media":
                    if not self.is_complete_metadata(stream, row):
                        break
                    stream.seek(0)
                yield stream, row["size"], "video/mp4" if kind == "media" else "application/json"
                return
        raise ArtifactError(404, "成品未就绪或已下架")

    @staticmethod
    def is_complete_metadata(stream, row):
        try:
            data = json.load(stream)
            info = os.fstat(stream.fileno())
            if info.st_size != row["size"] or str(info.st_mtime_ns) != json.loads(row["identity"]).get("mtimeNs"):
                return False
            source, series_id, episode_id, kind = (row[key] for key in ("source", "series_id", "episode_id", "kind"))
            if not isinstance(data, dict) or data.get("series_id") != series_id:
                return False
            public = data.get("public") or {}
            if not episode_id:
                if kind != "metadata" or data.get("kind") != "series" or data.get("source") != source:
                    return False
                episodes = data.get("episodes")
                if not isinstance(episodes, list) or not episodes:
                    return False
                ids, indices = set(), set()
                for episode in episodes:
                    vid, index = episode.get("episode_id"), episode.get("index")
                    if not isinstance(vid, str) or type(index) is not int or index < 1 or vid in ids or index in indices:
                        return False
                    prefix = series_id + ":" if source != "hongguo" else ""
                    pattern = r"[A-Za-z0-9_-]{1,200}" if source == "xifan" else r"[0-9]{1,30}"
                    if not vid.startswith(prefix) or not re.fullmatch(pattern, vid[len(prefix):]):
                        return False
                    ids.add(vid)
                    indices.add(index)
                return public.get("status") == "available" if source == "hongguo" else data.get("catalog_status") == "available"
            if (data.get("kind") != ("episode" if kind == "metadata" else kind)
                    or data.get("episode_id") != episode_id or data.get("source") not in (None, source)
                    or (data.get("index") is not None and row["episode_index"] is not None
                        and float(data["index"]) != row["episode_index"])):
                return False
            if kind == "metadata":
                return ("comments" not in data and "danmaku" not in data
                        and (public.get("status") == "available"
                             or (source != "hongguo" and public.get("status") == "unavailable")))
            discussion = data.get(kind) or {}
            if discussion.get("status") != "available" or not isinstance(discussion.get("items"), list):
                return False
            if kind == "comments":
                return discussion.get("source") == "official" and discussion.get("stop_reason") == "source_end"
            return not discussion.get("truncated") and discussion.get("stop_reason") in ("source_end", "timeline_end")
        except (AttributeError, OSError, TypeError, ValueError, OverflowError):
            return False

    def publication_backup(self, row):
        part = "base" if row["kind"] == "metadata" else row["kind"]
        try:
            with closing(sqlite3.connect(self.database_uri, uri=True, timeout=3)) as db:
                receipt = db.execute("""
                    SELECT json_extract(checkpoint.payload, '$.backup')
                    FROM output_checkpoints AS checkpoint
                    JOIN output_metadata AS work USING (batch, series, episode)
                    WHERE checkpoint.series=? AND checkpoint.episode=? AND checkpoint.part=?
                      AND json_extract(work.payload, '$.source')=?
                      AND json_extract(checkpoint.payload, '$.relativePath')=?
                      AND json_extract(checkpoint.payload, '$.previous.identity')=?
                      AND json_extract(checkpoint.payload, '$.previous.size')=?
                    LIMIT 1
                """, (row["series_id"], row["episode_id"], part + ":publication", row["source"],
                      row["relative_path"], row["identity"], row["size"])).fetchone()
        except sqlite3.Error as error:
            raise ArtifactError(503, "成品台账暂不可用") from error
        if receipt and isinstance(receipt[0], str):
            directory, _, filename = receipt[0].rpartition("/")
            if (directory == row["relative_path"].rpartition("/")[0]
                    and re.fullmatch(r"\.hg-metadata-[a-f0-9-]+\.tmp\.previous", filename)):
                return receipt[0]
        return None

    def open_available(self, row):
        try:
            return self.open_verified(row), row
        except ArtifactError as original:
            if row["kind"] == "media":
                raise
            backup = self.publication_backup(row)
            if backup:
                try:
                    return self.open_verified(row, backup), row
                except ArtifactError:
                    pass
            # The old backup may have disappeared after the new row was committed.
            current = self.read_rows(row["source"], row["series_id"], row["episode_id"], row["kind"])
            if current:
                return self.open_verified(current[0]), current[0]
            raise original

    def open_verified(self, row, relative_path=None):
        parts = (relative_path or row["relative_path"]).split("/")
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
