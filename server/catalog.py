from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
import struct
import tempfile
import zlib
from contextlib import contextmanager
from pathlib import Path
from typing import Any

if __package__:
    from .store import Store, _LOCK, now
else:
    from store import Store, _LOCK, now


QUESTION_LIMIT = 500
SET_QUESTION_LIMIT = 1000
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_IMAGE_PIXELS = 40_000_000
_ID = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
_ENTITIES = {
    "bank": ("banks", None, None),
    "library": ("libraries", "bank_id", "bankId"),
    "pointSet": ("point_sets", "bank_id", "bankId"),
    "point": ("points", "point_set_id", "pointSetId"),
}


def _identifier(value: Any, label: str = "id") -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ValueError(f"{label} 仅允许 1 至 128 位字母、数字、下划线和连字符")
    return value


def _text(value: Any, label: str, limit: int, required: bool = False) -> str:
    if not isinstance(value, str) or len(value) > limit or "\x00" in value:
        raise ValueError(f"{label} 必须是长度不超过 {limit} 的文本")
    value = value.strip()
    if required and not value:
        raise ValueError(f"缺少 {label}")
    return value


def _integer(value: Any, label: str, minimum: int, maximum: int) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{label} 必须是 {minimum} 至 {maximum} 的整数")
    return value


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


class _Connection(sqlite3.Connection):
    def __exit__(self, *args):
        try:
            return super().__exit__(*args)
        finally:
            self.close()


class CatalogStore(Store):
    def __init__(self, data_dir: str | Path):
        super().__init__(data_dir)
        self._migrate()

    def _conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=15, factory=_Connection)
        try:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout=15000")
            conn.execute("PRAGMA journal_mode=WAL")
            return conn
        except Exception:
            conn.close()
            raise

    def _seed(self, conn: sqlite3.Connection) -> None:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(set_questions)")}
        if "number" not in columns:
            super()._seed(conn)

    @contextmanager
    def _write(self):
        with _LOCK, self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except sqlite3.IntegrityError as error:
                raise ValueError("数据存在冲突，请检查 ID、周标识或关联关系") from error

    def _migrate(self) -> None:
        with self._write() as conn:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(set_questions)")}
            if "number" not in columns:
                conn.execute("ALTER TABLE set_questions ADD COLUMN number INTEGER NOT NULL DEFAULT 0")
                conn.execute(
                    "UPDATE set_questions SET number=COALESCE("
                    "(SELECT number FROM questions WHERE qid=set_questions.qid), position)"
                )
            if "level" not in columns:
                conn.execute("ALTER TABLE set_questions ADD COLUMN level TEXT NOT NULL DEFAULT ''")
                conn.execute(
                    "UPDATE set_questions SET level=COALESCE("
                    "(SELECT level FROM questions WHERE qid=set_questions.qid), '')"
                )
            columns = {row[1] for row in conn.execute("PRAGMA table_info(questions)")}
            if "knowledge_json" not in columns:
                conn.execute("ALTER TABLE questions ADD COLUMN knowledge_json TEXT")
            if "default_score" not in columns:
                conn.execute("ALTER TABLE questions ADD COLUMN default_score INTEGER")
            for statement in (
                "CREATE TABLE IF NOT EXISTS point_sets (id TEXT PRIMARY KEY, bank_id TEXT NOT NULL,"
                " name TEXT NOT NULL, created_at TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS points (id TEXT PRIMARY KEY, point_set_id TEXT NOT NULL,"
                " name TEXT NOT NULL, created_at TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS question_points (qid TEXT NOT NULL, point_id TEXT NOT NULL,"
                " position INTEGER NOT NULL, PRIMARY KEY (qid, point_id))",
                "CREATE TABLE IF NOT EXISTS cloze_catalog (id INTEGER PRIMARY KEY, revision TEXT NOT NULL, data TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS cloze_points (point_id TEXT PRIMARY KEY)",
                "CREATE TABLE IF NOT EXISTS cloze_packs (id TEXT PRIMARY KEY, title TEXT, count INTEGER, revision TEXT, data TEXT)",
                "CREATE TABLE IF NOT EXISTS cloze_attempts (user_id TEXT, request_id TEXT, digest TEXT, title TEXT,"
                " correct INTEGER, total INTEGER, mistakes TEXT, created_at TEXT, PRIMARY KEY(user_id, request_id))",
                "CREATE INDEX IF NOT EXISTS idx_point_sets_bank ON point_sets(bank_id)",
                "CREATE INDEX IF NOT EXISTS idx_points_set ON points(point_set_id)",
                "CREATE INDEX IF NOT EXISTS idx_question_points_point ON question_points(point_id)",
                "CREATE INDEX IF NOT EXISTS idx_set_questions_qid ON set_questions(qid)",
                "CREATE TABLE IF NOT EXISTS catalog_set_meta (set_id TEXT PRIMARY KEY, meta_json TEXT NOT NULL)",
            ):
                conn.execute(statement)
            for table, condition in (
                ("sets", "set_id={row}.id"),
                ("set_questions", "set_id={row}.set_id"),
                ("questions", "set_id IN (SELECT set_id FROM set_questions WHERE qid={row}.qid)"),
                ("question_points", "set_id IN (SELECT set_id FROM set_questions WHERE qid={row}.qid)"),
                ("points", "set_id IN (SELECT sq.set_id FROM set_questions sq"
                 " JOIN question_points qp ON qp.qid=sq.qid WHERE qp.point_id={row}.id)"),
                ("libraries", "set_id IN (SELECT id FROM sets WHERE library_id={row}.id)"),
            ):
                for event, rows in (("INSERT", ("NEW",)), ("UPDATE", ("OLD", "NEW")), ("DELETE", ("OLD",))):
                    invalidations = " ".join(
                        f"DELETE FROM catalog_set_meta WHERE {condition.format(row=row)};" for row in rows
                    )
                    conn.execute(
                        f"CREATE TRIGGER IF NOT EXISTS invalidate_catalog_meta_{table}_{event.lower()}"
                        f" AFTER {event} ON {table} BEGIN {invalidations} END"
                    )

    @staticmethod
    def _default_score(difficulty: float) -> int:
        return max(2, round(10 + (1 - difficulty) * 20))

    def _read_question(self, conn: sqlite3.Connection, row: sqlite3.Row) -> dict[str, Any]:
        item = super()._question(row, include_answer=True)
        item["bankId"] = row["bank_id"]
        if row["knowledge_json"] is not None:
            item["knowledge"] = json.loads(row["knowledge_json"])
        linked = conn.execute(
            "SELECT p.id, p.name FROM question_points qp JOIN points p ON p.id=qp.point_id"
            " WHERE qp.qid=? ORDER BY qp.position, p.id", (row["qid"],)
        ).fetchall()
        item["knowledgeIds"] = [point["id"] for point in linked]
        item["knowledge"] = list(dict.fromkeys(item["knowledge"] + [point["name"] for point in linked]))
        item["score"] = row["default_score"] if row["default_score"] is not None else self._default_score(row["difficulty"])
        item["revision"] = hashlib.sha256(_json(item).encode("utf-8")).hexdigest()
        if "set_number" in row.keys():
            item.update(number=row["set_number"], level=row["set_level"], score=row["set_score"])
        return item

    def _load_set(self, conn: sqlite3.Connection, set_id: str, include_unpublished: bool) -> dict[str, Any] | None:
        row = conn.execute(
            "SELECT s.*, l.bank_id FROM sets s LEFT JOIN libraries l ON l.id=s.library_id"
            " WHERE s.id=? AND (s.published=1 OR ?)", (set_id, include_unpublished)
        ).fetchone()
        if row is None:
            return None
        rows = conn.execute(
            "SELECT q.*, sq.number AS set_number, sq.level AS set_level, sq.score AS set_score"
            " FROM set_questions sq JOIN questions q ON q.qid=sq.qid"
            " WHERE sq.set_id=? ORDER BY sq.position, sq.qid", (set_id,)
        ).fetchall()
        questions = [self._read_question(conn, question) for question in rows]
        levels: dict[str, dict[str, Any]] = {}
        for question in questions:
            level = question["level"]
            if level:
                group = levels.setdefault(level, {"id": level, "count": 0, "from": question["number"], "to": question["number"]})
                group["count"] += 1
                group["from"] = min(group["from"], question["number"])
                group["to"] = max(group["to"], question["number"])
        result = {
            **super()._set_meta(row),
            "bankId": row["bank_id"],
            "published": bool(row["published"]),
            "totalScore": sum(question["score"] for question in questions),
            "questionCount": len(questions),
            "levels": [levels[key] for key in sorted(levels)],
            "questions": questions,
        }
        result["revision"] = hashlib.sha256(_json(result).encode("utf-8")).hexdigest()
        return result

    def _sets(self, conn: sqlite3.Connection, include_unpublished: bool) -> list[dict[str, Any]]:
        result = []
        for row in conn.execute("SELECT id FROM sets WHERE published=1 OR ? ORDER BY created_at, id", (include_unpublished,)).fetchall():
            item = self._load_set(conn, row["id"], include_unpublished)
            item.pop("questions")
            result.append(item)
        return result

    def _public_sets(self, conn: sqlite3.Connection, refresh: bool = False) -> list[dict[str, Any]] | None:
        rows = conn.execute(
            "SELECT s.id, m.meta_json FROM sets s LEFT JOIN catalog_set_meta m ON m.set_id=s.id"
            " WHERE s.published=1 ORDER BY s.created_at, s.id"
        ).fetchall()
        if not refresh and any(row["meta_json"] is None for row in rows):
            return None
        result = []
        for row in rows:
            if row["meta_json"] is None:
                item = self._load_set(conn, row["id"], False)
                item.pop("questions")
                conn.execute(
                    "INSERT INTO catalog_set_meta (set_id, meta_json) VALUES (?,?)", (row["id"], _json(item))
                )
            else:
                item = json.loads(row["meta_json"])
            result.append(item)
        return result

    def _banks(self, conn: sqlite3.Connection, sets: list[dict[str, Any]]) -> list[dict[str, Any]]:
        sets_by_library: dict[str, list[dict[str, Any]]] = {}
        for item in sets:
            sets_by_library.setdefault(item["libraryId"], []).append(item)
        libraries_by_bank: dict[str, list[dict[str, Any]]] = {}
        for row in conn.execute("SELECT id, bank_id, name FROM libraries ORDER BY id"):
            library = dict(row)
            library["sets"] = sets_by_library.get(library["id"], [])
            libraries_by_bank.setdefault(library["bank_id"], []).append(library)
        return [
            {**dict(row), "libraries": libraries_by_bank.get(row["id"], [])}
            for row in conn.execute("SELECT id, name FROM banks ORDER BY id")
        ]

    def list_banks(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            conn.execute("BEGIN")
            sets = self._public_sets(conn)
            if sets is not None:
                return self._banks(conn, sets)
        with self._write() as conn:
            return self._banks(conn, self._public_sets(conn, True))

    def list_sets(self, include_unpublished: bool = False) -> list[dict[str, Any]]:
        with self._conn() as conn:
            conn.execute("BEGIN")
            if include_unpublished:
                return self._sets(conn, include_unpublished)
            sets = self._public_sets(conn)
            if sets is not None:
                return sets
        with self._write() as conn:
            return self._public_sets(conn, True)

    def get_set(self, set_id: str, include_unpublished: bool = False) -> dict[str, Any] | None:
        set_id = _identifier(set_id)
        with self._conn() as conn:
            conn.execute("BEGIN")
            return self._load_set(conn, set_id, include_unpublished)

    def get_question(self, qid: str) -> dict[str, Any] | None:
        qid = _identifier(qid)
        with self._conn() as conn:
            conn.execute("BEGIN")
            row = conn.execute("SELECT * FROM questions WHERE qid=?", (qid,)).fetchone()
            return self._read_question(conn, row) if row is not None else None

    def catalog(self) -> dict[str, Any]:
        with self._conn() as conn:
            conn.execute("BEGIN")
            sets = self._sets(conn, True)
            return {
                "banks": self._banks(conn, sets),
                "pointSets": [dict(row) for row in conn.execute("SELECT id, bank_id AS bankId, name FROM point_sets ORDER BY id")],
                "points": [dict(row) for row in conn.execute("SELECT id, point_set_id AS pointSetId, name FROM points ORDER BY id")],
                "sets": sets,
            }

    def save_entity(self, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(kind, str) or kind not in _ENTITIES or not isinstance(payload, dict):
            raise ValueError("无效的实体类型或内容")
        table, parent_column, parent_key = _ENTITIES[kind]
        entity_id = _identifier(payload.get("id"))
        name = _text(payload.get("name"), "名称", 200, True)
        with self._write() as conn:
            existing = conn.execute(f"SELECT * FROM {table} WHERE id=?", (entity_id,)).fetchone()
            result = {"id": entity_id, "name": name}
            if parent_column:
                parent = _identifier(payload.get(parent_key, existing[parent_column] if existing else None), parent_key)
                parent_table = "point_sets" if kind == "point" else "banks"
                parent_row = conn.execute(f"SELECT * FROM {parent_table} WHERE id=?", (parent,)).fetchone()
                if parent_row is None:
                    raise ValueError("所属题库或考点集不存在")
                if existing and existing[parent_column] != parent:
                    if kind == "library" and conn.execute("SELECT 1 FROM sets WHERE library_id=? LIMIT 1", (entity_id,)).fetchone():
                        raise ValueError("题集库包含题集，不能更换所属题库")
                    if kind == "pointSet" and conn.execute("SELECT 1 FROM points WHERE point_set_id=? LIMIT 1", (entity_id,)).fetchone():
                        raise ValueError("考点集包含考点，不能更换所属题库")
                    if kind == "point" and conn.execute(
                        "SELECT 1 FROM question_points qp JOIN questions q ON q.qid=qp.qid"
                        " WHERE qp.point_id=? AND q.bank_id<>? LIMIT 1", (entity_id, parent_row["bank_id"])
                    ).fetchone():
                        raise ValueError("考点已被其他题库的题目引用")
                conn.execute(
                    f"INSERT INTO {table} (id, name, {parent_column}, created_at) VALUES (?,?,?,?)"
                    f" ON CONFLICT(id) DO UPDATE SET name=excluded.name, {parent_column}=excluded.{parent_column}",
                    (entity_id, name, parent, now()),
                )
                result[parent_key] = parent
            else:
                conn.execute(
                    "INSERT INTO banks (id, name, created_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name",
                    (entity_id, name, now()),
                )
            return result

    def delete_entity(self, kind: str, entity_id: str) -> dict[str, bool] | None:
        if not isinstance(kind, str) or kind not in _ENTITIES:
            raise ValueError("无效的实体类型")
        entity_id = _identifier(entity_id)
        table = _ENTITIES[kind][0]
        checks = {
            "bank": (("libraries", "bank_id"), ("point_sets", "bank_id"), ("questions", "bank_id")),
            "library": (("sets", "library_id"),),
            "pointSet": (("points", "point_set_id"),),
            "point": (("question_points", "point_id"), ("cloze_points", "point_id")),
        }
        with self._write() as conn:
            if conn.execute(f"SELECT 1 FROM {table} WHERE id=?", (entity_id,)).fetchone() is None:
                return None
            for child_table, column in checks[kind]:
                if conn.execute(f"SELECT 1 FROM {child_table} WHERE {column}=? LIMIT 1", (entity_id,)).fetchone():
                    raise ValueError("存在子项或题目引用，不能删除")
            conn.execute(f"DELETE FROM {table} WHERE id=?", (entity_id,))
            return {"ok": True}

    def list_questions(self, bank: str = "", query: str = "") -> list[dict[str, Any]]:
        if not isinstance(bank, str):
            raise ValueError("bank 必须是题库 ID 或空字符串")
        if bank:
            bank = _identifier(bank, "bank")
        query = _text(query, "搜索词", 200)
        escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        with self._conn() as conn:
            conn.execute("BEGIN")
            rows = conn.execute(
                "SELECT * FROM questions WHERE (?='' OR bank_id=?) AND (?='' OR qid LIKE ? ESCAPE '\\'"
                " OR stem LIKE ? ESCAPE '\\' OR source LIKE ? ESCAPE '\\' OR knowledge LIKE ? ESCAPE '\\'"
                " OR EXISTS (SELECT 1 FROM question_points qp JOIN points p ON p.id=qp.point_id"
                " WHERE qp.qid=questions.qid AND p.name LIKE ? ESCAPE '\\')) ORDER BY bank_id, number, qid LIMIT ?",
                (bank, bank, query, *([f"%{escaped}%"] * 5), QUESTION_LIMIT),
            ).fetchall()
            return [self._read_question(conn, row) for row in rows]

    def _normalize_question(self, conn: sqlite3.Connection, payload: Any, bank: str | None = None, incomplete: bool = False) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("题目必须是对象")
        qid = _identifier(payload.get("id"), "题目 id")
        existing = conn.execute("SELECT * FROM questions WHERE qid=?", (qid,)).fetchone()
        if existing is not None and payload.get("revision") != self._read_question(conn, existing)["revision"]:
            raise ValueError(f"题目 {qid} 的 revision 缺失或已过期，请重新加载后重试")
        bank_id = _identifier(payload.get("bankId", bank or (existing["bank_id"] if existing else "bank_bio")), "bankId")
        if bank is not None and bank_id != bank:
            raise ValueError("题目与题集必须属于同一题库")
        if conn.execute("SELECT 1 FROM banks WHERE id=?", (bank_id,)).fetchone() is None:
            raise ValueError("题库不存在")
        if existing and existing["bank_id"] != bank_id and conn.execute(
            "SELECT 1 FROM set_questions sq JOIN sets s ON s.id=sq.set_id"
            " LEFT JOIN libraries l ON l.id=s.library_id WHERE sq.qid=? AND (l.bank_id IS NULL OR l.bank_id<>?) LIMIT 1",
            (qid, bank_id),
        ).fetchone():
            raise ValueError("题目已被其他题库的题集引用")
        if payload.get("type", "single_choice") != "single_choice":
            raise ValueError("当前仅支持 single_choice")
        difficulty = payload.get("difficulty", 0.85)
        if isinstance(difficulty, bool) or not isinstance(difficulty, (int, float)) or not 0 <= difficulty <= 1 or not math.isfinite(difficulty):
            raise ValueError("difficulty 必须为 0 至 1 的有限数值")
        options = payload.get("options", {})
        if not isinstance(options, dict) or set(options) - set("ABCD"):
            raise ValueError("选项必须是 A、B、C、D 组成的对象")
        options = {letter: _text(options.get(letter, ""), f"选项 {letter}", 20000, not incomplete) for letter in "ABCD"}
        answer = _text(payload.get("answer", ""), "答案", 1).upper()
        if answer not in ("", "A", "B", "C", "D") or (not incomplete and not answer):
            raise ValueError("答案必须为 A、B、C、D 之一")
        knowledge = payload.get("knowledge", [])
        if isinstance(knowledge, str):
            knowledge = [part.strip() for part in knowledge.split(",") if part.strip()]
        if not isinstance(knowledge, list) or len(knowledge) > 100:
            raise ValueError("knowledge 必须是最多 100 项的文本列表")
        knowledge = list(dict.fromkeys(_text(name, "考点名称", 200, True) for name in knowledge))
        point_ids = payload.get("knowledgeIds", [])
        if not isinstance(point_ids, list) or len(point_ids) > 100:
            raise ValueError("knowledgeIds 必须是最多 100 项的 ID 列表")
        point_ids = list(dict.fromkeys(_identifier(point_id, "考点 id") for point_id in point_ids))
        for point_id in point_ids:
            point = conn.execute(
                "SELECT p.name, ps.bank_id FROM points p JOIN point_sets ps ON ps.id=p.point_set_id WHERE p.id=?", (point_id,)
            ).fetchone()
            if point is None or point["bank_id"] != bank_id:
                raise ValueError("考点不存在或不属于该题库")
            if point["name"] not in knowledge:
                knowledge.append(point["name"])
        image = _text(payload.get("image", ""), "图片路径", 512)
        if image and not re.fullmatch(r"/assets/[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+\.(?:png|jpe?g|gif|webp)", image, re.I):
            raise ValueError("图片必须使用本站的栅格图片资源路径")
        return {
            "id": qid,
            "bankId": bank_id,
            "number": _integer(payload.get("number", existing["number"] if existing else 0), "题号", 0, 1_000_000),
            "type": "single_choice",
            "stem": _text(payload.get("stem", ""), "题干", 100000, True),
            "options": options,
            "answer": answer,
            "explanation": _text(payload.get("explanation", ""), "解析", 200000),
            "difficulty": float(difficulty),
            "source": _text(payload.get("source", ""), "来源", 1000),
            "knowledge": knowledge,
            "knowledgeIds": point_ids,
            "image": image,
            "level": _text(payload.get("level", existing["level"] if existing else ""), "关卡", 100),
            "score": _integer(payload.get("score", self._default_score(difficulty)), "分值", 1, 100000),
        }

    def _upsert_question(self, conn: sqlite3.Connection, question: dict[str, Any], update_defaults: bool) -> None:
        linked_names = {
            conn.execute("SELECT name FROM points WHERE id=?", (point_id,)).fetchone()["name"]
            for point_id in question["knowledgeIds"]
        }
        legacy = [name for name in question["knowledge"] if name not in linked_names]
        columns = ("qid", "bank_id", "number", "type", "stem", "options", "answer", "difficulty", "source",
                   "knowledge", "image", "explanation", "level", "created_at", "knowledge_json", "default_score")
        values = (question["id"], question["bankId"], question["number"], question["type"], question["stem"],
                  _json(question["options"]), question["answer"], question["difficulty"], question["source"],
                  ",".join(question["knowledge"]), question["image"], question["explanation"], question["level"], now(),
                  _json(legacy), question["score"])
        excluded = {"qid", "created_at"} if update_defaults else {"qid", "created_at", "number", "level", "default_score"}
        updates = ",".join(f"{column}=excluded.{column}" for column in columns if column not in excluded)
        conn.execute(
            f"INSERT INTO questions ({','.join(columns)}) VALUES ({','.join('?' for _ in columns)})"
            f" ON CONFLICT(qid) DO UPDATE SET {updates}", values,
        )
        conn.execute("DELETE FROM question_points WHERE qid=?", (question["id"],))
        conn.executemany("INSERT INTO question_points (qid, point_id, position) VALUES (?,?,?)", [
            (question["id"], point_id, position) for position, point_id in enumerate(question["knowledgeIds"])
        ])

    def _export_questions(self, qids: list[str]) -> None:
        with self._conn() as conn:
            conn.execute("BEGIN")
            for qid in qids:
                row = conn.execute("SELECT * FROM questions WHERE qid=?", (qid,)).fetchone()
                question = self._read_question(conn, row)
                path = self.question_path(qid)
                temporary = None
                try:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as file:
                        temporary = Path(file.name)
                        file.write(_json(question))
                    os.replace(temporary, path)
                except OSError:
                    pass
                finally:
                    if temporary is not None:
                        try:
                            temporary.unlink(missing_ok=True)
                        except OSError:
                            pass

    def save_question(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._write() as conn:
            question = self._normalize_question(conn, payload)
            self._upsert_question(conn, question, True)
            row = conn.execute("SELECT * FROM questions WHERE qid=?", (question["id"],)).fetchone()
            result = self._read_question(conn, row)
        self._export_questions([question["id"]])
        return result

    def publish_set(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("题集必须是对象")
        set_id = _identifier(payload.get("id") or payload.get("weekKey"), "题集 id")
        published = payload.get("published", True)
        if type(published) is not bool:
            raise ValueError("published 必须是布尔值")
        raw_questions = payload.get("questions", [])
        if not isinstance(raw_questions, list) or len(raw_questions) > SET_QUESTION_LIMIT or (published and not raw_questions):
            raise ValueError(f"已发布题集需要 1 至 {SET_QUESTION_LIMIT} 道题目，草稿可为空")
        with self._write() as conn:
            existing = conn.execute("SELECT * FROM sets WHERE id=?", (set_id,)).fetchone()
            if existing is not None and payload.get("revision") != self._load_set(conn, set_id, True)["revision"]:
                raise ValueError(f"题集 {set_id} 的 revision 缺失或已过期，请重新加载后重试")
            library_id = _identifier(payload.get("libraryId", existing["library_id"] if existing else "lib_weekly"), "libraryId")
            library = conn.execute("SELECT bank_id FROM libraries WHERE id=?", (library_id,)).fetchone()
            if library is None or conn.execute("SELECT 1 FROM banks WHERE id=?", (library["bank_id"],)).fetchone() is None:
                raise ValueError("题集库或所属题库不存在")
            if payload.get("bankId", library["bank_id"]) != library["bank_id"]:
                raise ValueError("题集库不属于指定题库")
            week_key = _text(payload.get("weekKey", existing["week_key"] if existing else set_id), "weekKey", 128, True)
            title = _text(payload.get("title", existing["title"] if existing else "未命名题集"), "标题", 500, True)
            subtitle = _text(payload.get("subtitle", existing["subtitle"] if existing else ""), "副标题", 2000)
            duration = _integer(payload.get("durationSec", existing["duration_sec"] if existing else 0), "时长", 0, 604800)
            questions = []
            seen_ids: set[str] = set()
            seen_numbers: set[int] = set()
            for position, raw in enumerate(raw_questions, 1):
                if not isinstance(raw, dict):
                    raise ValueError("题目必须是对象")
                raw = {"id": f"{set_id}-q{position}", "number": position, **raw}
                incomplete = not published
                if incomplete and isinstance(raw.get("id"), str) and conn.execute(
                    "SELECT 1 FROM set_questions sq JOIN sets s ON s.id=sq.set_id"
                    " WHERE sq.qid=? AND s.published=1 AND s.id<>? LIMIT 1", (raw["id"], set_id)
                ).fetchone():
                    incomplete = False
                question = self._normalize_question(conn, raw, library["bank_id"], incomplete)
                if question["id"] in seen_ids or question["number"] in seen_numbers or question["number"] == 0:
                    raise ValueError("同一题集不能有重复 ID、重复题号或零题号")
                seen_ids.add(question["id"])
                seen_numbers.add(question["number"])
                questions.append(question)
            conn.execute(
                "INSERT INTO sets (id, week_key, title, subtitle, library_id, duration_sec, total_score, published, created_at)"
                " VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET week_key=excluded.week_key, title=excluded.title,"
                " subtitle=excluded.subtitle, library_id=excluded.library_id, duration_sec=excluded.duration_sec,"
                " total_score=excluded.total_score, published=excluded.published",
                (set_id, week_key, title, subtitle, library_id, duration, sum(q["score"] for q in questions), int(published), now()),
            )
            conn.execute("DELETE FROM set_questions WHERE set_id=?", (set_id,))
            for position, question in enumerate(questions, 1):
                self._upsert_question(conn, question, False)
                conn.execute(
                    "INSERT INTO set_questions (set_id, qid, position, score, number, level) VALUES (?,?,?,?,?,?)",
                    (set_id, question["id"], position, question["score"], question["number"], question["level"]),
                )
            result = self._load_set(conn, set_id, True)
        self._export_questions([question["id"] for question in questions])
        return result

    def unpublish(self, set_id: str) -> dict[str, bool] | None:
        set_id = _identifier(set_id)
        with self._write() as conn:
            if conn.execute("SELECT 1 FROM sets WHERE id=?", (set_id,)).fetchone() is None:
                return None
            conn.execute("UPDATE sets SET published=0 WHERE id=?", (set_id,))
            return {"ok": True}

    def save_asset(self, set_id: str, filename: str, blob: bytes) -> str:
        set_id = _identifier(set_id, "资源目录")
        if not isinstance(filename, str) or not filename or len(filename) > 255 or any(char in filename for char in ("/", "\\", "\x00")):
            raise ValueError("图片文件名无效")
        if not isinstance(blob, bytes) or not 0 < len(blob) <= MAX_IMAGE_BYTES:
            raise ValueError("图片必须是非空字节，大小不超过 8 MiB")
        suffix = Path(filename).suffix.lower()
        if suffix not in (".png", ".jpg", ".jpeg", ".gif", ".webp"):
            raise ValueError("仅允许 PNG、JPEG、GIF、WebP 栅格图，禁止 SVG")
        try:
            image_type, width, height = _image_info(blob)
        except (ValueError, struct.error, zlib.error, IndexError) as error:
            raise ValueError("图片内容损坏或不是支持的栅格图") from error
        if suffix not in ({"png": (".png",), "jpg": (".jpg", ".jpeg"), "gif": (".gif",), "webp": (".webp",)}[image_type]):
            raise ValueError("图片扩展名与实际内容不一致")
        if not 0 < width <= 16384 or not 0 < height <= 16384 or width * height > MAX_IMAGE_PIXELS:
            raise ValueError("图片尺寸超过限制")
        folder = self.data_dir / "assets" / set_id
        folder.mkdir(parents=True, exist_ok=True)
        root = (self.data_dir / "assets").resolve()
        if folder.is_symlink() or root not in folder.resolve().parents:
            raise ValueError("资源目录无效")
        name = f"{hashlib.sha256(blob).hexdigest()}.{image_type}"
        target = folder / name
        try:
            with target.open("xb") as file:
                file.write(blob)
        except FileExistsError:
            if target.is_symlink() or target.read_bytes() != blob:
                raise ValueError("资源路径冲突")
        return f"/assets/{set_id}/{name}"


def _image_info(blob: bytes) -> tuple[str, int, int]:
    if blob.startswith(b"\x89PNG\r\n\x1a\n"):
        offset = 8
        compressed = bytearray()
        width = height = 0
        palette = False
        ended = False
        while offset < len(blob):
            length = struct.unpack_from(">I", blob, offset)[0]
            kind = blob[offset + 4:offset + 8]
            end = offset + 12 + length
            if end > len(blob) or len(kind) != 4:
                raise ValueError("PNG 数据截断")
            data = blob[offset + 8:end - 4]
            crc = struct.unpack_from(">I", blob, end - 4)[0]
            if zlib.crc32(kind + data) != crc:
                raise ValueError("PNG 校验失败")
            if offset == 8:
                if kind != b"IHDR" or length != 13:
                    raise ValueError("PNG 缺少图头")
                width, height, depth, color, compression, filtering, interlace = struct.unpack(">IIBBBBB", data)
                depths = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}
                if depth not in depths.get(color, ()) or compression or filtering or interlace not in (0, 1):
                    raise ValueError("PNG 图头无效")
                if not 0 < width <= 16384 or not 0 < height <= 16384 or width * height > MAX_IMAGE_PIXELS:
                    raise ValueError("PNG 尺寸过大")
            elif kind == b"IHDR":
                raise ValueError("PNG 图头重复")
            if kind == b"PLTE":
                if not length or length % 3 or length > 768:
                    raise ValueError("PNG 调色板无效")
                palette = True
            if kind == b"IDAT":
                compressed.extend(data)
            if kind == b"IEND":
                if length or end != len(blob):
                    raise ValueError("PNG 结束标记无效")
                ended = True
                break
            offset = end
        if not ended or not compressed or (color == 3 and not palette):
            raise ValueError("PNG 数据不完整")
        channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color]
        passes = [(0, 0, 1, 1)] if not interlace else [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
        layouts = []
        for x, y, dx, dy in passes:
            w, h = max(0, (width - x + dx - 1) // dx), max(0, (height - y + dy - 1) // dy)
            if w and h:
                layouts.append(((w * depth * channels + 7) // 8 + 1, h))
        expected = sum(stride * rows for stride, rows in layouts)
        if expected > 64 * 1024 * 1024:
            raise ValueError("PNG 解压尺寸过大")
        decoder = zlib.decompressobj()
        pixels = decoder.decompress(compressed, expected + 1)
        if len(pixels) != expected or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
            raise ValueError("PNG 像素数据无效")
        offset = 0
        for stride, rows in layouts:
            if any(pixels[offset + row * stride] > 4 for row in range(rows)):
                raise ValueError("PNG 滤波器无效")
            offset += stride * rows
        return "png", width, height
    if blob.startswith(b"\xff\xd8"):
        offset = 2
        width = height = 0
        scanned = False
        while offset < len(blob):
            if blob[offset] != 255:
                raise ValueError("JPEG 标记无效")
            while offset < len(blob) and blob[offset] == 255:
                offset += 1
            marker = blob[offset]
            offset += 1
            if marker == 0xD9:
                if offset != len(blob) or not scanned or not width or not height:
                    raise ValueError("JPEG 数据不完整")
                return "jpg", width, height
            if marker in (0, 0xD8) or 0xD0 <= marker <= 0xD7:
                raise ValueError("JPEG 标记无效")
            length = struct.unpack_from(">H", blob, offset)[0]
            if length < 2 or offset + length > len(blob):
                raise ValueError("JPEG 数据截断")
            if marker in (0xC0, 0xC1, 0xC2):
                if length < 11:
                    raise ValueError("JPEG 图头无效")
                height, width = struct.unpack_from(">HH", blob, offset + 3)
                components = blob[offset + 7]
                if components not in (1, 3, 4) or length != 8 + 3 * components:
                    raise ValueError("JPEG 颜色分量无效")
            offset += length
            if marker == 0xDA:
                start = offset
                while offset < len(blob):
                    if blob[offset] != 255:
                        offset += 1
                    elif offset + 1 < len(blob) and (blob[offset + 1] == 0 or 0xD0 <= blob[offset + 1] <= 0xD7):
                        offset += 2
                    else:
                        break
                scanned = scanned or offset > start
        raise ValueError("JPEG 缺少结束标记")
    if blob.startswith((b"GIF87a", b"GIF89a")):
        width, height = struct.unpack_from("<HH", blob, 6)
        flags = blob[10]
        offset = 13 + (3 * (2 ** ((flags & 7) + 1)) if flags & 128 else 0)
        frames = 0
        while offset < len(blob):
            marker = blob[offset]
            offset += 1
            if marker == 0x3B:
                if offset != len(blob) or not frames:
                    raise ValueError("GIF 数据不完整")
                return "gif", width, height
            if marker == 0x2C:
                left, top, w, h, flags = struct.unpack_from("<HHHHB", blob, offset)
                if not w or not h or left + w > width or top + h > height:
                    raise ValueError("GIF 帧尺寸无效")
                offset += 9 + (3 * (2 ** ((flags & 7) + 1)) if flags & 128 else 0)
                if not 2 <= blob[offset] <= 8:
                    raise ValueError("GIF 编码无效")
                offset += 1
                frames += 1
            elif marker == 0x21:
                offset += 1
            else:
                raise ValueError("GIF 标记无效")
            blocks = 0
            while True:
                size = blob[offset]
                offset += 1
                if not size:
                    break
                offset += size
                blocks += 1
                if offset >= len(blob):
                    raise ValueError("GIF 数据截断")
            if marker == 0x2C and not blocks:
                raise ValueError("GIF 帧为空")
        raise ValueError("GIF 缺少结束标记")
    if blob.startswith(b"RIFF") and blob[8:12] == b"WEBP":
        if struct.unpack_from("<I", blob, 4)[0] + 8 != len(blob):
            raise ValueError("WebP 长度无效")
        offset = 12
        dimensions = None
        frame_dimensions = None
        while offset < len(blob):
            kind = blob[offset:offset + 4]
            length = struct.unpack_from("<I", blob, offset + 4)[0]
            data = blob[offset + 8:offset + 8 + length]
            offset += 8 + length + (length & 1)
            if offset > len(blob) or len(data) != length:
                raise ValueError("WebP 数据截断")
            if kind == b"VP8 " and length > 10 and data[3:6] == b"\x9d\x01\x2a" and not data[0] & 1:
                w, h = struct.unpack_from("<HH", data, 6)
                frame_dimensions = (w & 0x3FFF, h & 0x3FFF)
            elif kind == b"VP8L" and length > 5 and data[0] == 0x2F:
                bits = int.from_bytes(data[1:5], "little")
                if bits >> 29:
                    raise ValueError("WebP 版本无效")
                frame_dimensions = ((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1)
            elif kind == b"VP8X":
                if length != 10 or data[0] & 2:
                    raise ValueError("不支持动态 WebP")
                dimensions = (int.from_bytes(data[4:7], "little") + 1, int.from_bytes(data[7:10], "little") + 1)
        if frame_dimensions is None or (dimensions is not None and dimensions != frame_dimensions):
            raise ValueError("WebP 图像数据无效")
        return "webp", *frame_dimensions
    raise ValueError("不是支持的栅格图")
