"""离线格式化 Excel 批采目录内的节目 JSON。"""
import argparse
from contextlib import suppress
from decimal import Decimal
import json
import os
from pathlib import Path
import re
import stat
import tempfile


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("存在重复字段")
    return fields


def format_file(path, sid, apply):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("跳过链接或非普通文件")
    raw = path.read_bytes()
    doc = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique_fields)
    if not isinstance(doc, dict) or doc.get("kind") != "series" or doc.get("series_id") != sid:
        raise ValueError("节目类型或 ID 不匹配")
    pretty = (json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")
    if raw == pretty:
        return False
    if json.loads(raw, parse_float=Decimal) != json.loads(pretty, parse_float=Decimal):
        raise ValueError("格式化会改变数据或数值精度")
    if apply:
        stream = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
        tmp = Path(stream.name)
        try:
            with stream:
                stream.write(pretty)
                stream.flush()
                os.fsync(stream.fileno())
            tmp.chmod(stat.S_IMODE(info.st_mode))
            if path.is_symlink() or path.read_bytes() != raw:
                raise ValueError("原文件已变化，请稍后重试")
            tmp.replace(path)
        finally:
            with suppress(FileNotFoundError):
                tmp.unlink()
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, default=Path(__file__).resolve().parent / "download",
                        help="批采 JSON 所在目录，默认是脚本旁的 download")
    parser.add_argument("--apply", action="store_true", help="原地写回，默认只预览")
    args = parser.parse_args()
    if not args.dir.is_dir():
        parser.error(f"目录不存在：{args.dir}")
    changed = unchanged = failed = 0
    for path in args.dir.iterdir():
        match = re.fullmatch(r"([1-9][0-9]{5,29})_metadata\.json", path.name)
        if not match:
            continue
        try:
            if format_file(path, match[1], args.apply):
                changed += 1
            else:
                unchanged += 1
        except (OSError, ValueError, RecursionError) as exc:
            failed += 1
            print(f"跳过 {path.name}：{exc}")
    print(f"{'已格式化' if args.apply else '待格式化'} {changed}，无需修改 {unchanged}，异常 {failed}")
    return int(failed > 0)


if __name__ == "__main__":
    raise SystemExit(main())
