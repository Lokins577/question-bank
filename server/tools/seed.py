from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from catalog import CatalogStore

DEFAULT_SRC = ROOT.parent / "external-example" / "bio-quest" / "data" / "week01.json"


class SeedStore(CatalogStore):
    def __init__(self, data_dir: Path, set_id: str, week_key: str):
        super().__init__(data_dir)
        self.seed_target = (set_id, week_key)

    @contextmanager
    def _write(self):
        with super()._write() as conn:
            target = getattr(self, "seed_target", None)
            if target and conn.execute("SELECT 1 FROM sets WHERE id=? OR week_key=?", target).fetchone():
                raise ValueError("题集 ID 或 weekKey 已存在，拒绝覆盖")
            yield conn

    def _upsert_question(self, conn, question, update_defaults):
        if conn.execute("SELECT 1 FROM questions WHERE qid=?", (question["id"],)).fetchone():
            raise ValueError(f"题目 {question['id']} 已存在，拒绝覆盖")
        super()._upsert_question(conn, question, update_defaults)


def seed(src: Path, set_id: str, data_dir: Path) -> dict:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", set_id):
        raise ValueError("题集 ID 仅允许 1 至 128 位字母、数字、下划线和连字符")
    payload = json.loads(src.read_text(encoding="utf-8"))
    if not isinstance(payload, dict) or not isinstance(payload.get("questions"), list) or not payload["questions"]:
        raise ValueError("源文件必须包含非空 questions 列表")
    questions = []
    assets = {}
    source_root = src.parent.parent.resolve()
    for item in payload["questions"]:
        if not isinstance(item, dict):
            raise ValueError("题目必须是对象")
        image = item.get("image", "")
        if not isinstance(image, str):
            raise ValueError("图片路径必须是文本")
        if image:
            if not re.fullmatch(r"/?assets/[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+\.(?:png|jpe?g|gif|webp)", image, re.I):
                raise ValueError("图片必须是源目录内的 assets 栅格图片路径")
            image = "/" + image.lstrip("/")
            source = (source_root / image.lstrip("/")).resolve()
            if source_root not in source.parents:
                raise ValueError("图片不能位于源目录之外")
            if image not in assets:
                assets[image] = (source.name, source.read_bytes())
        questions.append({**item, "image": image})

    week_key = payload.get("weekKey", set_id)
    if not isinstance(week_key, str) or not week_key.strip() or len(week_key) > 128 or "\x00" in week_key:
        raise ValueError("weekKey 必须是长度不超过 128 的非空文本")
    week_key = week_key.strip()
    store = SeedStore(data_dir, set_id, week_key)
    with store._conn() as conn:
        if conn.execute("SELECT 1 FROM sets WHERE id=? OR week_key=?", (set_id, week_key)).fetchone():
            raise ValueError("题集 ID 或 weekKey 已存在，拒绝覆盖")
        seen = set()
        for question in questions:
            normalized = store._normalize_question(conn, question, "bank_bio")
            qid = normalized["id"]
            if qid in seen or conn.execute("SELECT 1 FROM questions WHERE qid=?", (qid,)).fetchone():
                raise ValueError(f"题目 {qid} 重复或已存在，拒绝覆盖")
            seen.add(qid)

    asset_map = {
        image: store.save_asset(set_id, filename, blob)
        for image, (filename, blob) in assets.items()
    }
    for question in questions:
        if question["image"]:
            question["image"] = asset_map[question["image"]]
    result = store.publish_set({
        "id": set_id,
        "weekKey": week_key,
        "title": payload.get("title", "第 01 周训练"),
        "subtitle": payload.get("subtitle", ""),
        "durationSec": payload.get("durationSec", 0),
        "libraryId": "lib_weekly",
        "questions": questions,
    })
    return {"dataDir": str(data_dir), "set": result, "assets": asset_map}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="向显式指定的目录导入题集，拒绝覆盖已有题集或题目")
    parser.add_argument("source", nargs="?", type=Path, default=DEFAULT_SRC)
    parser.add_argument("set_id", nargs="?", default="week01")
    parser.add_argument("--data-dir", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        os.umask(0o077)
        result = seed(args.source.expanduser().resolve(), args.set_id, args.data_dir.expanduser().resolve())
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(1, f"导入失败：{error}\n")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
