from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from typing import Any

if __package__:
    from .store import now
else:
    from store import now


ROLES = frozenset(("student", "teacher", "editor", "admin"))
PASSWORD_ITERATIONS = 600_000
SESSION_TTL = 24 * 60 * 60
LOGIN_WINDOW = 15 * 60
LOGIN_ACCOUNT_LIMIT = 5
LOGIN_IP_LIMIT = 50
STUDENT_BATCH_LIMIT = 200
_TOKEN = re.compile(r"[A-Za-z0-9_-]{43}\Z")


def _payload(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError("请求必须是 JSON 对象")
    return value


def _text(value: Any, label: str, limit: int = 80, required: bool = True) -> str:
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError(f"{label} 必须是长度不超过 {limit} 的文本")
    if any(ord(char) < 32 or 127 <= ord(char) <= 159 or 0xD800 <= ord(char) <= 0xDFFF for char in value):
        raise ValueError(f"{label} 包含无效字符")
    value = value.strip()
    if required and not value:
        raise ValueError(f"缺少{label}")
    return value


def _password(value: Any, minimum: int = 8) -> str:
    if not isinstance(value, str) or not minimum <= len(value) <= 256 or not value.strip():
        raise ValueError(f"密码必须为 {minimum} 至 256 位非空文本")
    if any(char == "\x00" or 0xD800 <= ord(char) <= 0xDFFF for char in value):
        raise ValueError("密码包含无效字符")
    return value


def _hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PASSWORD_ITERATIONS)
    return f"pbkdf2_sha256${PASSWORD_ITERATIONS}${salt.hex()}${digest.hex()}"


def _verify_password(password: str, encoded: str) -> bool:
    try:
        algorithm, iterations, salt, expected = encoded.split("$")
        rounds = int(iterations)
        if algorithm != "pbkdf2_sha256" or not PASSWORD_ITERATIONS <= rounds <= 2_000_000:
            return False
        salt_bytes = bytes.fromhex(salt)
        expected_bytes = bytes.fromhex(expected)
        if len(salt_bytes) != 16 or len(expected_bytes) != 32:
            return False
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt_bytes, rounds)
        return hmac.compare_digest(digest, expected_bytes)
    except (AttributeError, TypeError, ValueError):
        return False


def _token_hash(token: Any) -> str | None:
    if not isinstance(token, str) or not _TOKEN.fullmatch(token):
        return None
    return hashlib.sha256(token.encode("ascii")).hexdigest()


_DUMMY_HASH = _hash_password(secrets.token_urlsafe(32))


class AuthService:
    def __init__(self, store):
        self.store = store
        with self._conn(write=True) as conn:
            for statement in (
                "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY,"
                " student_no TEXT NOT NULL UNIQUE, name TEXT NOT NULL,"
                " class_name TEXT NOT NULL DEFAULT '', role TEXT NOT NULL"
                " CHECK(role IN ('student','teacher','editor','admin')),"
                " show_student_no INTEGER NOT NULL DEFAULT 0 CHECK(show_student_no IN (0,1)),"
                " password_hash TEXT NOT NULL, created_at TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY,"
                " user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,"
                " created_at REAL NOT NULL, expires_at REAL NOT NULL)",
                "CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)",
                "CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at)",
                "CREATE TABLE IF NOT EXISTS login_limits (key TEXT PRIMARY KEY,"
                " attempts INTEGER NOT NULL, window_start REAL NOT NULL)",
                "CREATE INDEX IF NOT EXISTS idx_login_limits_window ON login_limits(window_start)",
            ):
                conn.execute(statement)

    @contextmanager
    def _conn(self, write: bool = False):
        conn = self.store._conn()
        try:
            conn.execute("PRAGMA busy_timeout=15000")
            conn.execute("PRAGMA foreign_keys=ON")
            with conn:
                if write:
                    conn.execute("BEGIN IMMEDIATE")
                yield conn
        finally:
            conn.close()

    @staticmethod
    def _user(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "studentNo": row["student_no"],
            "name": row["name"],
            "className": row["class_name"],
            "role": row["role"],
            "showStudentNo": bool(row["show_student_no"]),
        }

    @staticmethod
    def _user_id(user: Any) -> str:
        return _text(_payload(user).get("id"), "用户 ID", 128)

    def _reserve_login(self, student_no: str, ip: Any) -> tuple[str, str]:
        address = _text(ip, "IP 地址", 128)
        account_key = "account:" + hashlib.sha256(student_no.encode("utf-8")).hexdigest()
        ip_key = "ip:" + hashlib.sha256(address.encode("utf-8")).hexdigest()
        timestamp = time.time()
        with self._conn(write=True) as conn:
            conn.execute("DELETE FROM login_limits WHERE window_start<=?", (timestamp - LOGIN_WINDOW,))
            for key, limit in ((account_key, LOGIN_ACCOUNT_LIMIT), (ip_key, LOGIN_IP_LIMIT)):
                row = conn.execute("SELECT attempts FROM login_limits WHERE key=?", (key,)).fetchone()
                if row is not None and row["attempts"] >= limit:
                    raise ValueError("登录尝试过于频繁，请稍后重试")
            for key in (account_key, ip_key):
                conn.execute(
                    "INSERT INTO login_limits (key, attempts, window_start) VALUES (?,1,?)"
                    " ON CONFLICT(key) DO UPDATE SET attempts=attempts+1",
                    (key, timestamp),
                )
        return account_key, ip_key

    def login(self, payload: dict[str, Any], ip: str) -> dict[str, Any]:
        payload = _payload(payload)
        try:
            student_no = _text(payload.get("studentNo"), "学号")
            password = _password(payload.get("password"), minimum=1)
        except ValueError:
            raise ValueError("学号或密码错误") from None
        account_key, ip_key = self._reserve_login(student_no, ip)
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM users WHERE student_no=?", (student_no,)).fetchone()
        if not _verify_password(password, row["password_hash"] if row is not None else _DUMMY_HASH) or row is None:
            raise ValueError("学号或密码错误")
        token = secrets.token_urlsafe(32)
        with self._conn(write=True) as conn:
            current = conn.execute(
                "SELECT * FROM users WHERE id=? AND password_hash=?", (row["id"], row["password_hash"])
            ).fetchone()
            if current is None:
                raise ValueError("学号或密码错误")
            timestamp = time.time()
            conn.execute("DELETE FROM sessions WHERE expires_at<=?", (timestamp,))
            conn.execute(
                "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)",
                (_token_hash(token), row["id"], timestamp, timestamp + SESSION_TTL),
            )
            conn.execute("DELETE FROM login_limits WHERE key=?", (account_key,))
            conn.execute("UPDATE login_limits SET attempts=MAX(0,attempts-1) WHERE key=?", (ip_key,))
        return {"token": token, "user": self._user(current)}

    def authenticate(self, token: str) -> dict[str, Any] | None:
        digest = _token_hash(token)
        if digest is None:
            return None
        with self._conn() as conn:
            row = conn.execute(
                "SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id"
                " WHERE s.token_hash=? AND s.expires_at>?", (digest, time.time())
            ).fetchone()
        return self._user(row) if row is not None else None

    def logout(self, token: str) -> None:
        digest = _token_hash(token)
        if digest is not None:
            with self._conn(write=True) as conn:
                conn.execute("DELETE FROM sessions WHERE token_hash=?", (digest,))

    def profile(self, user: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
        user_id = self._user_id(user)
        payload = _payload(payload)
        with self._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
            if row is None:
                raise ValueError("用户不存在")
            name = _text(payload.get("name", row["name"]), "姓名")
            show = payload.get("showStudentNo", bool(row["show_student_no"]))
            if type(show) is not bool:
                raise ValueError("showStudentNo 必须是布尔值")
            conn.execute("UPDATE users SET name=?, show_student_no=? WHERE id=?", (name, int(show), user_id))
            row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        return self._user(row)

    def password(self, user: dict[str, Any], payload: dict[str, Any], token: str) -> None:
        user_id = self._user_id(user)
        payload = _payload(payload)
        old_password = _password(payload.get("oldPassword"), minimum=1)
        new_password = _password(payload.get("newPassword"))
        digest = _token_hash(token)
        with self._conn() as conn:
            row = conn.execute(
                "SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id"
                " WHERE u.id=? AND s.token_hash=? AND s.expires_at>?", (user_id, digest, time.time())
            ).fetchone()
        if row is None or not _verify_password(old_password, row["password_hash"]):
            raise ValueError("原密码错误或登录会话已失效")
        encoded = _hash_password(new_password)
        with self._conn(write=True) as conn:
            cursor = conn.execute(
                "UPDATE users SET password_hash=? WHERE id=? AND password_hash=?"
                " AND EXISTS (SELECT 1 FROM sessions WHERE user_id=? AND token_hash=? AND expires_at>?)",
                (encoded, user_id, row["password_hash"], user_id, digest, time.time()),
            )
            if cursor.rowcount != 1:
                raise ValueError("密码或登录会话已变化，请重新登录")
            conn.execute("DELETE FROM sessions WHERE user_id=? AND token_hash<>?", (user_id, digest))

    def students(self) -> list[dict[str, Any]]:
        with self._conn() as conn:
            rows = conn.execute("SELECT * FROM users WHERE role='student' ORDER BY class_name, student_no").fetchall()
        return [self._user(row) for row in rows]

    def create_students(self, payload: dict[str, Any]) -> dict[str, Any]:
        payload = _payload(payload)
        if "role" in payload and payload["role"] != "student":
            raise ValueError("学生管理只能建立 student 账号")
        if "students" not in payload:
            return {"created": [self.create_user(payload, "student")], "errors": []}
        students = payload["students"]
        if not isinstance(students, list) or not 1 <= len(students) <= STUDENT_BATCH_LIMIT:
            raise ValueError(f"students 必须是包含 1 至 {STUDENT_BATCH_LIMIT} 项的数组")
        created = []
        errors = []
        for item in students:
            try:
                created.append(self.create_user(item, "student"))
            except ValueError as error:
                student_no = item.get("studentNo", "") if isinstance(item, dict) else ""
                if not isinstance(student_no, str):
                    student_no = ""
                errors.append({"studentNo": student_no[:80], "error": str(error)})
        return {"created": created, "errors": errors}

    def reset_student(self, payload: dict[str, Any]) -> None:
        payload = _payload(payload)
        user_id = _text(payload.get("id"), "学生 ID", 128)
        encoded = _hash_password(_password(payload.get("password")))
        with self._conn(write=True) as conn:
            cursor = conn.execute(
                "UPDATE users SET password_hash=? WHERE id=? AND role='student'", (encoded, user_id)
            )
            if cursor.rowcount != 1:
                raise ValueError("学生不存在，不能重置非学生账号")
            conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))

    def create_user(self, payload: dict[str, Any], role: str) -> dict[str, Any]:
        payload = _payload(payload)
        if not isinstance(role, str) or role not in ROLES:
            raise ValueError("角色必须为 student、teacher、editor 或 admin")
        if "role" in payload and payload["role"] != role:
            raise ValueError("请求角色与允许建立的角色不符")
        student_no = _text(payload.get("studentNo"), "学号")
        name = _text(payload.get("name"), "姓名")
        class_name = _text(payload.get("className", ""), "班级", required=False)
        encoded = _hash_password(_password(payload.get("password")))
        user_id = secrets.token_hex(16)
        try:
            with self._conn(write=True) as conn:
                conn.execute(
                    "INSERT INTO users (id, student_no, name, class_name, role, password_hash, created_at)"
                    " VALUES (?,?,?,?,?,?,?)", (user_id, student_no, name, class_name, role, encoded, now())
                )
                row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        except sqlite3.IntegrityError:
            raise ValueError("学号已存在") from None
        return self._user(row)
