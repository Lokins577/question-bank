from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

if __package__:
    from .scoring import points_for
    from .store import _LOCK
else:
    from scoring import points_for
    from store import _LOCK


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _text(value: Any, label: str, limit: int, required: bool = False) -> str:
    if not isinstance(value, str) or len(value) > limit or "\x00" in value:
        raise ValueError(f"{label}格式无效")
    value = value.strip()
    if required and not value:
        raise ValueError(f"缺少{label}")
    return value


def _truthy(value: Any) -> bool:
    return value is True or value == 1 or str(value).lower() in ("true", "yes", "1")


class PracticeService:
    def __init__(self, store: Any):
        self.store = store
        with _LOCK, closing(self.store._conn()) as conn:
            conn.execute("PRAGMA busy_timeout=15000")
            conn.execute("BEGIN IMMEDIATE")
            conn.executescript(
                "CREATE TABLE IF NOT EXISTS practice_sessions ("
                "id TEXT PRIMARY KEY, request_key TEXT, request_fingerprint TEXT, user_id TEXT NOT NULL,"
                "set_id TEXT NOT NULL, set_title TEXT NOT NULL, set_meta_json TEXT NOT NULL, revision TEXT NOT NULL,"
                "student_no TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', class_name TEXT NOT NULL DEFAULT '',"
                "show_student_no INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL, level TEXT NOT NULL DEFAULT '',"
                "ranked INTEGER NOT NULL DEFAULT 0, question_count INTEGER NOT NULL, started_at TEXT NOT NULL,"
                "submitted_at TEXT, score INTEGER NOT NULL DEFAULT 0, base_score INTEGER NOT NULL DEFAULT 0,"
                "correct INTEGER NOT NULL DEFAULT 0, current_combo INTEGER NOT NULL DEFAULT 0,"
                "combo_max INTEGER NOT NULL DEFAULT 0, duration_sec INTEGER NOT NULL DEFAULT 0, result_json TEXT,"
                "UNIQUE(user_id, request_key));"
                "CREATE TABLE IF NOT EXISTS practice_questions ("
                "session_id TEXT NOT NULL, qid TEXT NOT NULL, position INTEGER NOT NULL, question_json TEXT NOT NULL,"
                "selected TEXT, is_correct INTEGER, base_score INTEGER NOT NULL DEFAULT 0,"
                "earned_score INTEGER NOT NULL DEFAULT 0, combo INTEGER NOT NULL DEFAULT 0,"
                "answer_seq INTEGER, answered_at TEXT, feedback_json TEXT,"
                "PRIMARY KEY(session_id, qid));"
                "CREATE INDEX IF NOT EXISTS idx_practice_sessions_user_set"
                " ON practice_sessions(user_id, set_id, submitted_at);"
                "CREATE INDEX IF NOT EXISTS idx_practice_sessions_board"
                " ON practice_sessions(set_id, ranked, submitted_at);"
                "CREATE INDEX IF NOT EXISTS idx_practice_sessions_ranked_best"
                " ON practice_sessions(set_id, user_id, score DESC, duration_sec, submitted_at, id)"
                " WHERE ranked=1 AND submitted_at IS NOT NULL;"
                "CREATE INDEX IF NOT EXISTS idx_practice_sessions_class"
                " ON practice_sessions(class_name, set_id, submitted_at);"
                "CREATE INDEX IF NOT EXISTS idx_practice_questions_latest"
                " ON practice_questions(session_id, answered_at, answer_seq);"
            )
            conn.commit()

    @contextmanager
    def _connection(self, write: bool = False) -> Iterator[sqlite3.Connection]:
        lock = _LOCK if write else _NullLock()
        with lock, closing(self.store._conn()) as conn:
            conn.execute("PRAGMA busy_timeout=15000")
            if write:
                conn.execute("BEGIN IMMEDIATE")
            else:
                conn.execute("BEGIN")
            try:
                yield conn
            except Exception:
                conn.rollback()
                raise
            else:
                conn.commit()

    @staticmethod
    def _user(user: Any) -> dict[str, Any]:
        if not isinstance(user, dict):
            raise ValueError("需要登录")
        user_id = user.get("id")
        if not isinstance(user_id, (str, int)) or not str(user_id).strip():
            raise ValueError("需要登录")
        return {
            "id": _text(str(user_id), "用户 ID", 128, True),
            "studentNo": _text(user.get("studentNo", ""), "学号", 128),
            "name": _text(user.get("name", ""), "姓名", 200),
            "className": _text(user.get("className", ""), "班级", 200),
            "showStudentNo": _truthy(user.get("showStudentNo", False)),
        }

    @staticmethod
    def _set_meta(set_data: dict[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in set_data.items() if key != "questions"}

    @staticmethod
    def _client_question(question: dict[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in question.items() if key not in ("answer", "explanation")}

    def _session(self, conn: sqlite3.Connection, user_id: str, session_id: Any) -> sqlite3.Row:
        if not isinstance(session_id, str) or not session_id:
            raise ValueError("缺少练习会话 ID")
        row = conn.execute(
            "SELECT * FROM practice_sessions WHERE id=? AND user_id=?", (session_id, user_id)
        ).fetchone()
        if row is None:
            raise ValueError("练习会话不存在")
        return row

    def start(self, user: Any, payload: Any) -> dict[str, Any]:
        account = self._user(user)
        if not isinstance(payload, dict):
            raise ValueError("请求内容无效")
        set_id = _text(payload.get("setId"), "题集 ID", 128, True)
        level = _text(payload.get("level", ""), "关卡", 128)
        mode = payload.get("mode", "ranked")
        if mode not in ("ranked", "practice"):
            raise ValueError("练习模式无效")
        if mode == "ranked" and level:
            raise ValueError("排名模式不能指定关卡")
        request_key = payload.get("requestId", payload.get("idempotencyKey"))
        if request_key is not None:
            request_key = _text(request_key, "幂等键", 128, True)
        fingerprint = hashlib.sha256(_json({"setId": set_id, "level": level, "mode": mode}).encode("utf-8")).hexdigest()
        if request_key is not None:
            with self._connection() as conn:
                existing = conn.execute(
                    "SELECT * FROM practice_sessions WHERE user_id=? AND request_key=?",
                    (account["id"], request_key),
                ).fetchone()
                if existing:
                    if existing["request_fingerprint"] != fingerprint:
                        raise ValueError("幂等键已用于其他练习请求")
                    return self._start_result(conn, existing)
        set_data = self.store.get_set(set_id)
        if not set_data:
            raise ValueError("题集不存在或未发布")
        questions = set_data.get("questions")
        if not isinstance(questions, list) or not questions:
            raise ValueError("题集没有可练习题目")
        all_questions = questions
        if level:
            questions = [question for question in all_questions if question.get("level", "") == level]
            if not questions:
                raise ValueError("关卡不存在或没有题目")
        meta = self._set_meta(set_data)
        revision = _text(str(set_data.get("revision") or ""), "内容修订号", 256)
        session_id = str(uuid.uuid4())
        started_at = _now()
        with self._connection(write=True) as conn:
            if request_key is not None:
                existing = conn.execute(
                    "SELECT * FROM practice_sessions WHERE user_id=? AND request_key=?",
                    (account["id"], request_key),
                ).fetchone()
                if existing:
                    if existing["request_fingerprint"] != fingerprint:
                        raise ValueError("幂等键已用于其他练习请求")
                    return self._start_result(conn, existing)
            conn.execute(
                "INSERT INTO practice_sessions (id, request_key, request_fingerprint, user_id, set_id,"
                " set_title, set_meta_json, revision, student_no, name, class_name, show_student_no, mode,"
                " level, ranked, question_count, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    session_id,
                    request_key,
                    fingerprint if request_key is not None else None,
                    account["id"],
                    set_id,
                    str(meta.get("title") or ""),
                    _json(meta),
                    revision,
                    account["studentNo"],
                    account["name"],
                    account["className"],
                    int(account["showStudentNo"]),
                    mode,
                    level,
                    int(mode == "ranked" and not level and len(questions) == len(all_questions)),
                    len(questions),
                    started_at,
                ),
            )
            for position, question in enumerate(questions, 1):
                qid = question.get("id")
                if not isinstance(qid, str) or not qid:
                    raise ValueError("题目 ID 无效")
                conn.execute(
                    "INSERT INTO practice_questions (session_id, qid, position, question_json) VALUES (?,?,?,?)",
                    (session_id, qid, position, _json(question)),
                )
            row = conn.execute("SELECT * FROM practice_sessions WHERE id=?", (session_id,)).fetchone()
            return self._start_result(conn, row)

    def _start_result(self, conn: sqlite3.Connection, session: sqlite3.Row) -> dict[str, Any]:
        questions = [
            self._client_question(json.loads(row["question_json"]))
            for row in conn.execute(
                "SELECT question_json FROM practice_questions WHERE session_id=? ORDER BY position",
                (session["id"],),
            ).fetchall()
        ]
        return {
            "sessionId": session["id"],
            "set": json.loads(session["set_meta_json"]),
            "questions": questions,
        }

    def check(self, user: Any, payload: Any) -> dict[str, Any]:
        account = self._user(user)
        if not isinstance(payload, dict):
            raise ValueError("请求内容无效")
        qid = _text(payload.get("qid"), "题目 ID", 128, True)
        answer = payload.get("answer")
        if not isinstance(answer, str):
            raise ValueError("答案必须是 A、B、C 或 D")
        answer = answer.strip().upper()
        if answer not in ("A", "B", "C", "D"):
            raise ValueError("答案必须是 A、B、C 或 D")
        with self._connection(write=True) as conn:
            session = self._session(conn, account["id"], payload.get("sessionId"))
            row = conn.execute(
                "SELECT * FROM practice_questions WHERE session_id=? AND qid=?",
                (session["id"], qid),
            ).fetchone()
            if row is None:
                raise ValueError("题目不属于当前练习")
            if row["feedback_json"] is not None:
                return json.loads(row["feedback_json"])
            if session["submitted_at"] is not None:
                raise ValueError("练习已交卷")
            question = json.loads(row["question_json"])
            correct_answer = str(question.get("answer") or "").strip().upper()
            is_correct = bool(correct_answer) and answer == correct_answer
            base_score = int(question.get("score") or points_for(question.get("difficulty", 0.85)))
            combo = session["current_combo"] + 1 if is_correct else 0
            combo_max = max(session["combo_max"], combo)
            earned = base_score + min(combo - 1, 5) * 2 if is_correct else 0
            current_score = session["score"] + earned
            base_total = session["base_score"] + (base_score if is_correct else 0)
            correct_total = session["correct"] + int(is_correct)
            answer_seq = conn.execute(
                "SELECT COALESCE(MAX(answer_seq), 0) + 1 FROM practice_questions WHERE session_id=?",
                (session["id"],),
            ).fetchone()[0]
            answered_at = _now()
            feedback = {
                "qid": qid,
                "isCorrect": bool(is_correct),
                "userAnswer": answer,
                "correctAnswer": correct_answer,
                "explanation": question.get("explanation") or "",
                "knowledge": question.get("knowledge") or [],
                "score": earned,
                "currentScore": current_score,
                "combo": combo,
                "comboMax": combo_max,
            }
            conn.execute(
                "UPDATE practice_questions SET selected=?, is_correct=?, base_score=?, earned_score=?,"
                " combo=?, answer_seq=?, answered_at=?, feedback_json=? WHERE session_id=? AND qid=?",
                (
                    answer,
                    int(is_correct),
                    base_score,
                    earned,
                    combo,
                    answer_seq,
                    answered_at,
                    _json(feedback),
                    session["id"],
                    qid,
                ),
            )
            conn.execute(
                "UPDATE practice_sessions SET score=?, base_score=?, correct=?, current_combo=?, combo_max=? WHERE id=?",
                (current_score, base_total, correct_total, combo, combo_max, session["id"]),
            )
            return feedback

    def submit(self, user: Any, payload: Any) -> dict[str, Any]:
        account = self._user(user)
        if not isinstance(payload, dict):
            raise ValueError("请求内容无效")
        with self._connection(write=True) as conn:
            session = self._session(conn, account["id"], payload.get("sessionId"))
            if session["result_json"] is not None:
                result = json.loads(session["result_json"])
                result["accuracy"] = result["correct"] / result["total"] if result["total"] else 0
                return result
            started = datetime.fromisoformat(session["started_at"])
            ended_at = _now()
            elapsed = max(0, int((datetime.fromisoformat(ended_at) - started).total_seconds()))
            rows = conn.execute(
                "SELECT * FROM practice_questions WHERE session_id=? ORDER BY position",
                (session["id"],),
            ).fetchall()
            detail = []
            for row in rows:
                question = json.loads(row["question_json"])
                correct_answer = str(question.get("answer") or "").strip().upper()
                is_correct = bool(row["is_correct"])
                base_score = int(row["base_score"] or question.get("score") or points_for(question.get("difficulty", 0.85)))
                detail.append(
                    {
                        "qid": row["qid"],
                        "number": question.get("number"),
                        "userAnswer": row["selected"] or "",
                        "correctAnswer": correct_answer,
                        "isCorrect": is_correct,
                        "score": int(row["earned_score"] or 0),
                        "baseScore": base_score,
                        "explanation": question.get("explanation") or "",
                        "knowledge": question.get("knowledge") or [],
                    }
                )
            total = len(rows)
            result = {
                "score": int(session["score"]),
                "baseScore": int(session["base_score"]),
                "correct": int(session["correct"]),
                "total": total,
                "accuracy": session["correct"] / total if total else 0,
                "comboMax": int(session["combo_max"]),
                "detail": detail,
                "durationSec": elapsed,
                "setId": session["set_id"],
                "sessionId": session["id"],
                "ranked": bool(session["ranked"]),
            }
            conn.execute(
                "UPDATE practice_sessions SET submitted_at=?, duration_sec=?, result_json=? WHERE id=?",
                (ended_at, elapsed, _json(result), session["id"]),
            )
            return result

    def progress(self, user: Any, set_id: str) -> dict[str, Any]:
        account = self._user(user)
        set_id = _text(set_id, "题集 ID", 128, True)
        with self._connection() as conn:
            session_rows = conn.execute(
                "SELECT * FROM practice_sessions WHERE user_id=? AND set_id=? ORDER BY started_at DESC",
                (account["id"], set_id),
            ).fetchall()
            latest_answers: dict[str, dict[str, Any]] = {}
            answer_rows = conn.execute(
                "SELECT pq.qid, pq.selected, pq.is_correct, pq.answered_at, pq.answer_seq, pq.question_json"
                " FROM practice_questions pq JOIN practice_sessions ps ON ps.id=pq.session_id"
                " WHERE ps.user_id=? AND ps.set_id=? AND pq.answered_at IS NOT NULL"
                " ORDER BY pq.answered_at DESC, ps.started_at DESC, ps.id DESC, pq.answer_seq DESC",
                (account["id"], set_id),
            ).fetchall()
            for row in answer_rows:
                if row["qid"] not in latest_answers:
                    question = json.loads(row["question_json"])
                    latest_answers[row["qid"]] = {
                        "selected": row["selected"],
                        "correct": bool(row["is_correct"]),
                        "level": question.get("level") or "",
                        "at": row["answered_at"],
                    }
            history = []
            for session in session_rows:
                if session["result_json"] is None:
                    continue
                history.append(
                    {
                        "id": session["id"],
                        "setId": session["set_id"],
                        "title": session["set_title"],
                        "score": int(session["score"]),
                        "baseScore": int(session["base_score"]),
                        "correct": int(session["correct"]),
                        "total": int(session["question_count"]),
                        "durationSec": int(session["duration_sec"]),
                        "createdAt": session["submitted_at"],
                        "mode": session["mode"],
                        "level": session["level"],
                    }
                )
                if len(history) == 100:
                    break
            scores = [int(row["score"]) for row in session_rows if row["ranked"] and row["result_json"] is not None]
            return {"attempts": latest_answers, "best": max(scores) if scores else 0, "history": history}

    @staticmethod
    def _profiles(conn: sqlite3.Connection, user_ids: set[str]) -> dict[str, dict[str, Any]]:
        if not user_ids:
            return {}
        tables = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").fetchone()
        if not tables:
            return {}
        columns = {row[1] for row in conn.execute("PRAGMA table_info(users)")}
        fields = {}
        for field, candidates in (
            ("name", ("name",)),
            ("class_name", ("class_name", "className")),
            ("student_no", ("student_no", "studentNo")),
            ("show_student_no", ("show_student_no", "showStudentNo")),
        ):
            for column in candidates:
                if column in columns:
                    fields[field] = column
                    break
        if "id" not in columns or not fields:
            return {}
        result = {}
        selected = ", ".join(f"{column} AS {field}" for field, column in fields.items())
        values = list(user_ids)
        for offset in range(0, len(values), 900):
            chunk = values[offset:offset + 900]
            marks = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT id, {selected} FROM users WHERE id IN ({marks})", chunk
            ).fetchall()
            for row in rows:
                result[str(row["id"])] = {field: row[field] for field in fields}
        return result

    @staticmethod
    def _board_row(rank: int, item: dict[str, Any], user_id: str | None) -> dict[str, Any]:
        student_no = item["student_no"] if _truthy(item["show_student_no"]) else ""
        return {
            "rank": rank,
            "name": item["name"],
            "className": item["class_name"],
            "studentNo": student_no[:-2] + "**" if student_no else "",
            "score": item["score"],
            "correct": item["correct"],
            "total": item["question_count"],
            "isMe": item["user_id"] == user_id if user_id is not None else False,
        }

    def board(self, scope: str, set_id: str, user: Any = None) -> dict[str, Any]:
        if scope not in ("week", "total"):
            raise ValueError("榜单范围无效")
        set_id = _text(set_id or "", "题集 ID", 128, scope == "week")
        account = self._user(user) if user is not None else None
        with self._connection() as conn:
            query = (
                "WITH ranked AS ("
                " SELECT id, user_id, student_no, name, class_name, show_student_no, score,"
                " correct, question_count, duration_sec, submitted_at,"
                " ROW_NUMBER() OVER (PARTITION BY set_id, user_id"
                " ORDER BY score DESC, duration_sec ASC, submitted_at ASC, id ASC) AS attempt_rank"
                " FROM practice_sessions WHERE ranked=1 AND submitted_at IS NOT NULL"
                + (" AND set_id=?" if scope == "week" else "")
                + ")"
            )
            if scope == "total":
                query += (
                    ", totals AS ("
                    " SELECT user_id, student_no, name, class_name, show_student_no,"
                    " SUM(score) OVER (PARTITION BY user_id) AS score,"
                    " SUM(correct) OVER (PARTITION BY user_id) AS correct,"
                    " SUM(question_count) OVER (PARTITION BY user_id) AS question_count,"
                    " FIRST_VALUE(duration_sec) OVER (PARTITION BY user_id"
                    " ORDER BY score DESC, duration_sec ASC, submitted_at ASC, id ASC) AS duration_sec,"
                    " MAX(submitted_at) OVER (PARTITION BY user_id) AS submitted_at,"
                    " ROW_NUMBER() OVER (PARTITION BY user_id"
                    " ORDER BY submitted_at DESC, score DESC, duration_sec ASC, id ASC) AS profile_rank"
                    " FROM ranked WHERE attempt_rank=1)"
                    " SELECT * FROM totals WHERE profile_rank=1"
                )
            else:
                query += " SELECT * FROM ranked WHERE attempt_rank=1"
            query += " ORDER BY score DESC, duration_sec ASC, submitted_at ASC, user_id ASC LIMIT 100"
            rows = [dict(row) for row in conn.execute(query, (set_id,) if scope == "week" else ()).fetchall()]
            profiles = self._profiles(conn, {str(item["user_id"]) for item in rows})
            for item in rows:
                profile = profiles.get(str(item["user_id"]), {})
                if account is not None and item["user_id"] == account["id"] and "show_student_no" not in profile:
                    item["show_student_no"] = account["showStudentNo"]
                item.update(profile)
            return {
                "rows": [
                    self._board_row(index, item, account["id"] if account else None)
                    for index, item in enumerate(rows, 1)
                ]
            }

    def stats(self, set_id: str, class_name: str = "") -> dict[str, Any]:
        set_id = _text(set_id, "题集 ID", 128, True)
        class_name = _text(class_name, "班级", 200)
        condition = "ps.set_id=?" + (" AND ps.class_name=?" if class_name else "")
        args = (set_id, class_name) if class_name else (set_id,)
        with self._connection() as conn:
            submitted = conn.execute(
                "SELECT COUNT(*) AS attempts, COUNT(DISTINCT user_id) AS students,"
                " COALESCE(AVG(base_score), 0) AS avg_score, COALESCE(MAX(base_score), 0) AS max_score,"
                " COALESCE(MIN(base_score), 0) AS min_score FROM practice_sessions ps"
                " WHERE " + condition + " AND ps.submitted_at IS NOT NULL",
                args,
            ).fetchone()
            question_stats: dict[str, dict[str, Any]] = {}
            knowledge_stats: dict[str, dict[str, int]] = {}
            answers = conn.execute(
                "SELECT pq.qid, pq.selected, pq.is_correct, pq.question_json, pq.answered_at"
                " FROM practice_sessions ps JOIN practice_questions pq ON pq.session_id=ps.id"
                " WHERE " + condition,
                args,
            )
            for row in answers:
                question = json.loads(row["question_json"])
                item = question_stats.setdefault(
                    row["qid"],
                    {
                        "qid": row["qid"],
                        "number": question.get("number"),
                        "stem": question.get("stem") or "",
                        "answered": 0,
                        "correct": 0,
                        "options": {option: 0 for option in ("A", "B", "C", "D")},
                        "_at": "",
                    },
                )
                if (row["answered_at"] or "") >= item["_at"]:
                    item.update(
                        number=question.get("number"),
                        stem=question.get("stem") or "",
                        _at=row["answered_at"] or "",
                    )
                if row["answered_at"] is None:
                    continue
                item["answered"] += 1
                item["correct"] += int(bool(row["is_correct"]))
                if row["selected"] in item["options"]:
                    item["options"][row["selected"]] += 1
                for name in dict.fromkeys(question.get("knowledge") or []):
                    point = knowledge_stats.setdefault(name, {"answered": 0, "correct": 0})
                    point["answered"] += 1
                    point["correct"] += int(bool(row["is_correct"]))
            try:
                set_data = self.store.get_set(set_id, include_unpublished=True)
            except TypeError:
                set_data = self.store.get_set(set_id)
            if set_data:
                for question in set_data.get("questions", []):
                    item = question_stats.setdefault(
                        question["id"],
                        {
                            "qid": question["id"],
                            "number": question.get("number"),
                            "stem": question.get("stem") or "",
                            "answered": 0,
                            "correct": 0,
                            "options": {option: 0 for option in ("A", "B", "C", "D")},
                            "_at": "",
                        },
                    )
            questions = []
            for item in sorted(question_stats.values(), key=lambda value: (value["number"] is None, value["number"] or 0, value["qid"])):
                answered = item.pop("answered")
                correct = item.pop("correct")
                item.pop("_at", None)
                questions.append(
                    {
                        **item,
                        "answered": answered,
                        "correct": correct,
                        "accuracy": correct / answered if answered else 0,
                    }
                )
            knowledge = [
                {
                    "name": name,
                    "answered": values["answered"],
                    "correct": values["correct"],
                    "accuracy": values["correct"] / values["answered"] if values["answered"] else 0,
                }
                for name, values in sorted(knowledge_stats.items())
            ]
            return {
                "attempts": submitted["attempts"],
                "students": submitted["students"],
                "avgScore": round(submitted["avg_score"], 1),
                "maxScore": submitted["max_score"],
                "minScore": submitted["min_score"],
                "questions": questions,
                "knowledge": knowledge,
            }

    def attempts(self, set_id: str = "", class_name: str = "") -> dict[str, Any]:
        set_id = _text(set_id, "题集 ID", 128)
        class_name = _text(class_name, "班级", 200)
        filters = []
        values: list[Any] = []
        if set_id:
            filters.append("set_id=?")
            values.append(set_id)
        if class_name:
            filters.append("class_name=?")
            values.append(class_name)
        filters.append("submitted_at IS NOT NULL")
        where = " WHERE " + " AND ".join(filters)
        with self._connection() as conn:
            rows = conn.execute(
                "SELECT id, student_no, name, class_name, set_id, set_title, score, base_score, correct,"
                " question_count, duration_sec, submitted_at, mode, level FROM practice_sessions"
                + where + " ORDER BY submitted_at DESC, id DESC LIMIT 100",
                values,
            ).fetchall()
            return {
                "attempts": [
                    {
                        "id": row["id"],
                        "studentNo": row["student_no"],
                        "name": row["name"],
                        "className": row["class_name"],
                        "setId": row["set_id"],
                        "title": row["set_title"],
                        "score": row["score"],
                        "baseScore": row["base_score"],
                        "correct": row["correct"],
                        "total": row["question_count"],
                        "durationSec": row["duration_sec"],
                        "createdAt": row["submitted_at"],
                        "mode": row["mode"],
                        "level": row["level"],
                    }
                    for row in rows
                ]
            }


class _NullLock:
    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False
