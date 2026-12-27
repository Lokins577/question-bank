#!/usr/bin/env python3
"""题库存储层：SQLite 做索引 / 判分，单题 JSON 文件做正文（一题一文件）。

目录结构（DATA_DIR 下）：
    data/bq.sqlite3
    data/questions/<qid 前 2 位>/<qid>.json
    data/assets/<set_id>/<filename>
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_LOCK = threading.Lock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS banks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS libraries (
  id TEXT PRIMARY KEY,
  bank_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sets (
  id TEXT PRIMARY KEY,
  week_key TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  library_id TEXT,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  total_score INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS set_questions (
  set_id TEXT NOT NULL,
  qid TEXT NOT NULL,
  position INTEGER NOT NULL,
  score INTEGER NOT NULL,
  PRIMARY KEY (set_id, qid)
);
CREATE TABLE IF NOT EXISTS questions (
  qid TEXT PRIMARY KEY,
  bank_id TEXT NOT NULL DEFAULT 'bank_bio',
  number INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL DEFAULT 'single_choice',
  stem TEXT NOT NULL DEFAULT '',
  options TEXT NOT NULL DEFAULT '{}',
  answer TEXT NOT NULL DEFAULT '',
  difficulty REAL NOT NULL DEFAULT 0.85,
  source TEXT NOT NULL DEFAULT '',
  knowledge TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  explanation TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_set_questions_set ON set_questions(set_id, position);
CREATE INDEX IF NOT EXISTS idx_questions_bank ON questions(bank_id, number);
CREATE TABLE IF NOT EXISTS attempts (
  set_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  class_name TEXT NOT NULL,
  score INTEGER NOT NULL,
  correct INTEGER NOT NULL,
  total INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (set_id, device_id)
);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _safe_id(value: str) -> str:
    value = re.sub(r"[^a-zA-Z0-9_-]+", "-", str(value or "")).strip("-")
    return value or "unknown"


class Store:
    def __init__(self, data_dir: str | Path):
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        (self.data_dir / "questions").mkdir(exist_ok=True)
        (self.data_dir / "assets").mkdir(exist_ok=True)
        self.db_path = self.data_dir / "bq.sqlite3"
        with self._conn() as conn:
            conn.executescript(SCHEMA)
            self._seed(conn)

    # ---------------------------------------------------------------- infra
    def _conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def _seed(self, conn: sqlite3.Connection) -> None:
        """默认题库 / 题集库，保证空库也能用。"""
        conn.execute(
            "INSERT OR IGNORE INTO banks (id, name, created_at) VALUES (?, ?, ?)",
            ("bank_bio", "生物题库", now()),
        )
        conn.execute(
            "INSERT OR IGNORE INTO libraries (id, bank_id, name, created_at) VALUES (?, ?, ?, ?)",
            ("lib_weekly", "bank_bio", "每周周测", now()),
        )

    # ---------------------------------------------------------------- reads
    def list_banks(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            banks = [dict(r) for r in conn.execute("SELECT * FROM banks ORDER BY id")]
            for bank in banks:
                bank["libraries"] = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM libraries WHERE bank_id=? ORDER BY id", (bank["id"],)
                    )
                ]
                for lib in bank["libraries"]:
                    lib["sets"] = [
                        self._set_meta(row)
                        for row in conn.execute(
                            "SELECT * FROM sets WHERE library_id=? AND published=1 ORDER BY created_at",
                            (lib["id"],),
                        )
                    ]
            return banks

    @staticmethod
    def _set_meta(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "weekKey": row["week_key"],
            "title": row["title"],
            "subtitle": row["subtitle"],
            "libraryId": row["library_id"],
            "durationSec": row["duration_sec"],
            "totalScore": row["total_score"],
        }

    def list_sets(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            sets = [self._set_meta(r) for r in conn.execute(
                "SELECT * FROM sets WHERE published=1 ORDER BY created_at"
            )]
            for item in sets:
                count = conn.execute(
                    "SELECT COUNT(*) FROM set_questions WHERE set_id=?", (item["id"],)
                ).fetchone()[0]
                item["questionCount"] = count
                levels = conn.execute(
                    "SELECT q.level, COUNT(*) AS n, MIN(q.number) AS lo, MAX(q.number) AS hi"
                    " FROM questions q JOIN set_questions sq ON sq.qid=q.qid"
                    " WHERE sq.set_id=? AND q.level<>'' GROUP BY q.level ORDER BY q.level",
                    (item["id"],),
                ).fetchall()
                item["levels"] = [
                    {"id": r["level"], "count": r["n"], "from": r["lo"], "to": r["hi"]}
                    for r in levels
                ]
            return sets

    def get_set(self, set_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM sets WHERE id=? AND published=1", (set_id,)).fetchone()
            if not row:
                return None
            meta = self._set_meta(row)
            rows = conn.execute(
                "SELECT q.*, sq.position, sq.score FROM questions q "
                "JOIN set_questions sq ON sq.qid=q.qid WHERE sq.set_id=? ORDER BY sq.position",
                (set_id,),
            ).fetchall()
            meta["questions"] = [self._question(row, include_answer=True) for row in rows]
            level_rows = conn.execute(
                "SELECT q.level, COUNT(*) AS n, MIN(q.number) AS lo, MAX(q.number) AS hi"
                " FROM questions q JOIN set_questions sq ON sq.qid=q.qid"
                " WHERE sq.set_id=? AND q.level<>'' GROUP BY q.level ORDER BY q.level",
                (set_id,),
            ).fetchall()
            meta["levels"] = [
                {"id": r["level"], "count": r["n"], "from": r["lo"], "to": r["hi"]}
                for r in level_rows
            ]
            return meta

    @staticmethod
    def _question(row: sqlite3.Row, *, include_answer: bool) -> dict[str, Any]:
        try:
            options = json.loads(row["options"] or "{}")
        except (ValueError, TypeError):
            options = {}
        item = {
            "id": row["qid"],
            "number": row["number"],
            "type": row["type"],
            "stem": row["stem"],
            "options": options,
            "difficulty": row["difficulty"],
            "source": row["source"],
            "knowledge": [k for k in (row["knowledge"] or "").split(",") if k],
            "image": row["image"],
            "level": row["level"],
            "score": row["score"] if "score" in row.keys() else 0,
        }
        if include_answer:
            item["answer"] = row["answer"]
            item["explanation"] = row["explanation"]
        return item

    def play_set(self, set_id: str) -> dict[str, Any] | None:
        """答题用：剔除 answer / explanation。"""
        data = self.get_set(set_id)
        if not data:
            return None
        for question in data["questions"]:
            question.pop("answer", None)
            question.pop("explanation", None)
        return data

    def get_question(self, qid: str) -> dict[str, Any] | None:
        file = self.question_path(qid)
        if file.exists():
            return json.loads(file.read_text(encoding="utf-8"))
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM questions WHERE qid=?", (qid,)).fetchone()
            return self._question(row, include_answer=True) if row else None

    # --------------------------------------------------------------- writes
    def question_path(self, qid: str) -> Path:
        key = _safe_id(qid)
        # 用题号的后两位做分片，避免所有题都挤进同一个目录
        digits = re.sub(r"[^0-9]", "", key)
        shard = f"{int(digits[-2:] or 0):02d}" if digits else key[:2].lower()
        return self.data_dir / "questions" / shard / f"{key}.json"

    def _write_question_file(self, question: dict[str, Any]) -> Path:
        path = self.question_path(question["id"])
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps(question, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        return path

    def save_asset(self, set_id: str, filename: str, blob: bytes) -> str:
        folder = self.data_dir / "assets" / _safe_id(set_id)
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / (_safe_id(Path(filename).stem) + (Path(filename).suffix or ".png"))
        target.write_bytes(blob)
        return f"/assets/{_safe_id(set_id)}/{target.name}"

    def publish_set(self, payload: dict[str, Any]) -> dict[str, Any]:
        """把教师清洗后的草稿写成「题集 + 单题 JSON」。"""
        set_id = _safe_id(payload.get("id") or payload.get("weekKey") or "set")
        week_key = str(payload.get("weekKey") or set_id)
        title = str(payload.get("title") or "未命名题集")
        subtitle = str(payload.get("subtitle") or "")
        library_id = str(payload.get("libraryId") or "lib_weekly")
        questions: list[dict[str, Any]] = list(payload.get("questions") or [])
        if not questions:
            raise ValueError("题集里没有题目")

        scored: list[tuple[dict[str, Any], int]] = []
        total = 0
        for index, raw in enumerate(questions, start=1):
            difficulty = float(raw.get("difficulty") or 0.85)
            points = max(2, round(10 + (1 - difficulty) * 20))
            question = {
                "id": str(raw.get("id") or f"{set_id}-q{index}"),
                "number": int(raw.get("number") or index),
                "type": str(raw.get("type") or "single_choice"),
                "stem": str(raw.get("stem") or "").strip(),
                "options": dict(raw.get("options") or {}),
                "answer": str(raw.get("answer") or "").strip().upper(),
                "difficulty": difficulty,
                "source": str(raw.get("source") or ""),
                "knowledge": list(raw.get("knowledge") or []),
                "image": str(raw.get("image") or ""),
                "explanation": str(raw.get("explanation") or ""),
                "level": str(raw.get("level") or ""),
                "bankId": str(raw.get("bankId") or "bank_bio"),
            }
            if not question["stem"]:
                raise ValueError(f"第 {index} 题缺少题干")
            if question["type"] == "single_choice" and not question["answer"]:
                raise ValueError(f"第 {index} 题缺少答案")
            scored.append((question, points))
            total += points

        with _LOCK, self._conn() as conn:
            conn.execute("DELETE FROM set_questions WHERE set_id=?", (set_id,))
            conn.execute("DELETE FROM sets WHERE id=?", (set_id,))
            conn.execute(
                "INSERT INTO sets (id, week_key, title, subtitle, library_id, duration_sec,"
                " total_score, published, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (
                    set_id,
                    week_key,
                    title,
                    subtitle,
                    library_id,
                    int(payload.get("durationSec") or 0),
                    total,
                    1,
                    now(),
                ),
            )
            for position, (question, points) in enumerate(scored, start=1):
                conn.execute(
                    "INSERT INTO questions (qid, bank_id, number, type, stem, options, answer,"
                    " difficulty, source, knowledge, image, explanation, level, created_at)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
                    " ON CONFLICT(qid) DO UPDATE SET number=excluded.number, type=excluded.type,"
                    " stem=excluded.stem, options=excluded.options, answer=excluded.answer,"
                    " difficulty=excluded.difficulty, source=excluded.source,"
                    " knowledge=excluded.knowledge, image=excluded.image,"
                    " explanation=excluded.explanation, level=excluded.level",
                    (
                        question["id"],
                        question["bankId"],
                        question["number"],
                        question["type"],
                        question["stem"],
                        json.dumps(question["options"], ensure_ascii=False),
                        question["answer"],
                        question["difficulty"],
                        question["source"],
                        ",".join(question["knowledge"]),
                        question["image"],
                        question["explanation"],
                        question["level"],
                        now(),
                    ),
                )
                conn.execute(
                    "INSERT INTO set_questions (set_id, qid, position, score) VALUES (?,?,?,?)",
                    (set_id, question["id"], position, points),
                )
                self._write_question_file(question)

        return {
            "id": set_id,
            "weekKey": week_key,
            "title": title,
            "questionCount": len(scored),
            "totalScore": total,
        }

    def save_attempt(self, set_id: str, student: dict[str, Any], result: dict[str, Any]) -> None:
        device_id = str(student.get("deviceId") or "").strip() or "anonymous"
        with _LOCK, self._conn() as conn:
            existing = conn.execute(
                "SELECT score FROM attempts WHERE set_id=? AND device_id=?",
                (set_id, device_id),
            ).fetchone()
            if existing and existing["score"] >= result["score"]:
                return
            conn.execute(
                "INSERT INTO attempts (set_id, device_id, name, class_name, score, correct,"
                " total, duration_sec, created_at) VALUES (?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(set_id, device_id) DO UPDATE SET name=excluded.name,"
                " class_name=excluded.class_name, score=excluded.score, correct=excluded.correct,"
                " total=excluded.total, duration_sec=excluded.duration_sec,"
                " created_at=excluded.created_at",
                (
                    set_id,
                    device_id,
                    str(student.get("name") or "匿名")[:20],
                    str(student.get("className") or "")[:30],
                    result["score"],
                    result["correct"],
                    result["total"],
                    int(result.get("durationSec") or 0),
                    now(),
                ),
            )

    def leaderboard(self, scope: str = "week", set_id: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
        with self._conn() as conn:
            if scope == "total":
                rows = conn.execute(
                    "SELECT device_id, name, class_name, SUM(score) AS score,"
                    " SUM(correct) AS correct, SUM(total) AS total"
                    " FROM attempts GROUP BY device_id ORDER BY score DESC LIMIT ?",
                    (limit,),
                ).fetchall()
                return [
                    {
                        "rank": i + 1,
                        "name": r["name"],
                        "className": r["class_name"],
                        "deviceId": r["device_id"],
                        "scope": "total",
                        "score": r["score"],
                        "correct": r["correct"],
                        "total": r["total"],
                    }
                    for i, r in enumerate(rows)
                ]
            rows = conn.execute(
                "SELECT * FROM attempts WHERE set_id=? ORDER BY score DESC, duration_sec ASC LIMIT ?",
                (set_id, limit),
            ).fetchall()
            return [
                {
                    "rank": i + 1,
                    "name": r["name"],
                    "className": r["class_name"],
                    "deviceId": r["device_id"],
                    "setId": r["set_id"],
                    "score": r["score"],
                    "correct": r["correct"],
                    "total": r["total"],
                }
                for i, r in enumerate(rows)
            ]

    def stats(self, set_id: str) -> dict[str, Any]:
        """教师端：卷面整体答题情况。"""
        with self._conn() as conn:
            set_row = conn.execute("SELECT * FROM sets WHERE id=?", (set_id,)).fetchone()
            if not set_row:
                return {}
            agg = conn.execute(
                "SELECT COUNT(*) AS attempts, AVG(score) AS avg_score, MAX(score) AS max_score,"
                " MIN(score) AS min_score FROM attempts WHERE set_id=?",
                (set_id,),
            ).fetchone()
            return {
                "set": self._set_meta(set_row),
                "attempts": agg["attempts"] or 0,
                "avgScore": round(agg["avg_score"] or 0, 1),
                "maxScore": agg["max_score"] or 0,
                "minScore": agg["min_score"] or 0,
            }
