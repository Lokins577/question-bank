from __future__ import annotations

import base64
import hashlib
import http.client
import io
import json
import os
import secrets
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.parse
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from copy import deepcopy
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from server.auth import AuthService
from server.catalog import CatalogStore


ORIGINS = (
    "https://student.http.test", "https://teacher.http.test", "https://bank.http.test",
)
PASSWORD = "Http-test-password-1"
MAX_BODY = 64 * 1024
TEACHER_GET = (
    "/api/teacher/sets", "/api/teacher/students", "/api/teacher/stats?set=http-set", "/api/teacher/attempts",
)
CONTENT_GET = (
    "/api/content/catalog", "/api/content/questions", "/api/content/sets/http-set",
)
TEACHER_POST = ("/api/teacher/students", "/api/teacher/students/reset-password")
CONTENT_POST = tuple(f"/api/content/{name}" for name in (
    "banks", "libraries", "point-sets", "points", "delete", "questions", "publish",
    "unpublish", "import-docx", "upload-image",
))
PRIVATE_GET = ("/api/auth/me", "/api/me/progress?set=http-set", *TEACHER_GET, *CONTENT_GET)
PRIVATE_POST = (
    "/api/auth/logout", "/api/auth/profile", "/api/auth/password", "/api/practice/start",
    "/api/check", "/api/submit", *TEACHER_POST, *CONTENT_POST,
)


def set_payload(set_id: str = "http-set") -> dict:
    return {
        "id": set_id, "weekKey": set_id, "title": "HTTP 测试题集", "subtitle": "临时数据",
        "bankId": "bank_bio", "libraryId": "lib_weekly", "durationSec": 600, "published": True,
        "questions": [
            {
                "id": f"{set_id}-q{number}", "bankId": "bank_bio", "number": number,
                "type": "single_choice", "stem": f"第 {number} 题的题干",
                "options": {letter: f"选项 {letter}" for letter in "ABCD"},
                "answer": answer, "explanation": f"第 {number} 题解析", "difficulty": 0.85,
                "source": "HTTP 测试", "knowledge": knowledge, "knowledgeIds": [], "image": "",
                "level": "L1" if number <= 2 else "L2", "score": number * 10,
            }
            for number, (answer, knowledge) in enumerate(
                (("A", ["细胞"]), ("B", ["细胞", "遗传"]), ("C", ["遗传"]), ("D", ["生态"])), 1,
            )
        ],
    }


def png_bytes() -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(b"\x00\x20\x80\x40")) + chunk(b"IEND", b"")
    )


def docx_bytes() -> bytes:
    paragraphs = [
        "1. [2026·HTTP·0.85] 细胞的结构是什么？",
        "A．细胞膜 B．细胞壁 C．细胞核 D．细胞质",
        "2. [2026·HTTP·0.75] 缺少答案的草稿题",
        "A．甲 B．乙 C．丙 D．丁",
    ]
    body = []
    for index, text in enumerate(paragraphs):
        body.append(f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>")
        if index == 0:
            body.append('<w:p><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p>')
    body.append(
        "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc></w:tr>"
        "<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"
    )
    document = (
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body>'
        + "".join(body) + "</w:body></w:document>"
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", document)
        archive.writestr(
            "word/_rels/document.xml.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Target="media/picture.png" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"/>'
            "</Relationships>",
        )
        archive.writestr("word/media/picture.png", png_bytes())
    return buffer.getvalue()


class HTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.template = tempfile.TemporaryDirectory(prefix="bioquest-http-template-")
        cls.addClassCleanup(cls.template.cleanup)
        cls.template_data = Path(cls.template.name) / "data"
        store = CatalogStore(cls.template_data)
        auth = AuthService(store)
        cls.users = {}
        for number, role in enumerate(("student", "teacher", "editor", "admin", "other"), 1):
            cls.users[role] = auth.create_user({
                "studentNo": f"2026000{number}", "password": PASSWORD, "name": f"HTTP-{role}",
                "className": "二班" if role == "other" else "一班",
            }, "student" if role == "other" else role)
        store.publish_set(set_payload())
        draft = set_payload("http-draft")
        draft["published"] = False
        store.publish_set(draft)

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="bioquest-http-")
        self.addCleanup(self.temporary.cleanup)
        self.data = Path(self.temporary.name) / "data"
        self.data.mkdir()
        with closing(sqlite3.connect(self.template_data / "bq.sqlite3")) as source:
            with closing(sqlite3.connect(self.data / "bq.sqlite3")) as destination:
                source.backup(destination)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.worker_key = secrets.token_hex(32)
        self.env = {name: value for name, value in os.environ.items() if not name.startswith("BQ_")}
        self.env.update({
            "BQ_DATA_DIR": str(self.data), "BQ_BIND": "127.0.0.1", "BQ_PORT": str(self.port),
            "BQ_WORKER_KEY": self.worker_key, "BQ_REQUIRE_WORKER_KEY": "1",
            "BQ_CORS_ORIGINS": f"{ORIGINS[0]}, {ORIGINS[1]}\n{ORIGINS[2]}",
            "BQ_MAX_BODY": str(MAX_BODY), "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1",
        })
        self.tokens = {}
        self.log = (Path(self.temporary.name) / "app.log").open("w+b")
        self.addCleanup(self.log.close)
        self.process = None
        self.addCleanup(self.stop_server)
        self.start_server()

    def start_server(self) -> None:
        self.process = subprocess.Popen(
            [sys.executable, "-B", str(ROOT / "server" / "app.py")],
            cwd=self.temporary.name, env=self.env, stdout=self.log, stderr=subprocess.STDOUT,
        )
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                self.log.seek(0)
                self.fail(f"真实 app.py 启动失败：{self.log.read().decode('utf-8', errors='replace')}")
            try:
                status, _, body = self.request("GET", "/health", timeout=0.2)
                if status == 200 and json.loads(body).get("ok") is True:
                    return
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(0.03)
        self.fail("真实 app.py 健康检查超时")

    def stop_server(self) -> None:
        if self.process is not None:
            if self.process.poll() is None:
                self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)

    def request(
        self, method: str, path: str, payload=None, *, role=None, token=None, origin=ORIGINS[0],
        headers=None, raw=None, extra_headers=(), shutdown_write=False, timeout=5,
    ) -> tuple[int, dict, bytes]:
        if role is not None:
            token = self.token(role)
        outgoing = {"X-Worker-Key": self.worker_key, "Connection": "close"}
        if origin is not None:
            outgoing["Origin"] = origin
        if token is not None:
            outgoing["Authorization"] = f"Bearer {token}"
        body = raw
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        if body is not None:
            outgoing["Content-Type"] = "application/json"
            outgoing["Content-Length"] = str(len(body))
        outgoing.update(headers or {})
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            connection.putrequest(method, path, skip_accept_encoding=True)
            for name, value in (*outgoing.items(), *extra_headers):
                if value is not None:
                    connection.putheader(name, value)
            connection.endheaders(body)
            if shutdown_write:
                connection.sock.shutdown(socket.SHUT_WR)
            response = connection.getresponse()
            return response.status, {key.lower(): value for key, value in response.getheaders()}, response.read()
        finally:
            connection.close()

    def json_request(self, method: str, path: str, payload=None, *, status=200, cache="no-store", **kwargs) -> dict:
        actual, headers, body = self.request(method, path, payload, **kwargs)
        self.assertEqual(actual, status, f"{method} {path} 的 HTTP 状态码，Content-Type={headers.get('content-type')}")
        self.assertEqual(headers.get("content-type"), "application/json; charset=utf-8")
        self.assertEqual(headers.get("content-length"), str(len(body)))
        self.assertEqual(headers.get("cache-control"), cache)
        self.assertEqual(headers.get("x-content-type-options"), "nosniff")
        self.assertIn("Origin", headers.get("vary", "").split(", "))
        self.assertNotIn("access-control-allow-credentials", headers)
        result = json.loads(body.decode("utf-8"))
        self.assertIsInstance(result, dict)
        if status >= 400:
            self.assertEqual(set(result), {"error"})
            self.assertIsInstance(result["error"], str)
            self.assertTrue(result["error"].strip())
            for private in ("Traceback", "sqlite3.", str(ROOT), str(self.data), self.worker_key):
                self.assertNotIn(private, result["error"])
        return result

    def error(self, method: str, path: str, payload=None, *, status=400, message=None, **kwargs) -> dict:
        result = self.json_request(method, path, payload, status=status, **kwargs)
        if message is not None:
            self.assertEqual(result, {"error": message})
        return result

    def login(self, role="student", password=PASSWORD) -> dict:
        result = self.json_request("POST", "/api/auth/login", {
            "studentNo": self.users[role]["studentNo"], "password": password,
        })
        self.assertEqual(set(result), {"token", "user"})
        self.assertRegex(result["token"], r"^[A-Za-z0-9_-]{43}$")
        return result

    def token(self, role="student") -> str:
        if role not in self.tokens:
            self.tokens[role] = self.login(role)["token"]
        return self.tokens[role]

    def start(self, role="student", **payload) -> dict:
        return self.json_request("POST", "/api/practice/start", {
            "setId": "http-set", "mode": "ranked", "requestId": secrets.token_hex(12), **payload,
        }, role=role)

    def check(self, session: dict, number: int, answer: str, role="student") -> dict:
        return self.json_request("POST", "/api/check", {
            "sessionId": session["sessionId"], "qid": f"http-set-q{number}", "answer": answer,
        }, role=role)

    def sql(self, statement: str, parameters=()) -> None:
        with closing(sqlite3.connect(self.data / "bq.sqlite3")) as conn:
            with conn:
                conn.execute(statement, parameters)

    def test_cloze_publish_practice_retry_and_history(self):
        url = '/api/content/cloze'
        submit = '/api/cloze/submit'
        teacher = '/api/teacher/cloze'
        self.error('GET', url, role='student', status=403)
        self.error('GET', teacher, role='student', status=403)
        self.error('GET', '/api/cloze', status=401)
        self.json_request('POST', '/api/content/point-sets', dict(id='ps', bankId='bank_bio', name='考点集'), role='editor')
        self.json_request('POST', '/api/content/points', dict(id='p', pointSetId='ps', name='考点'), role='editor')
        data = self.json_request('GET', url, role='editor')
        terms = [dict(id=i, name=i, pointIds=['p'], aliases=[], enabled=i != 'F') for i in 'ABCDEF']
        blank = dict(pointId='p', termId='A', prefer=['B'], exclude=['E'])
        lesson = dict(id='unit', title='单元', text='选{{1}}。', blanks=[blank], published=False)
        data.update(terms=terms, lessons=[lesson])
        draft = self.json_request('POST', url, data, role='editor')
        self.assertFalse(self.json_request('GET', '/api/cloze', role='student')['lessons'])
        self.error('POST', url, data, role='editor', status=409)
        data['revision'] = draft['revision']
        lesson['published'] = True
        terms[1]['aliases'] = ['a']
        self.error('POST', url, data, role='editor')
        terms[1]['aliases'] = []
        blank['exclude'].append('C')
        self.error('POST', url, data, role='editor')
        blank['exclude'].pop()
        saved = self.json_request('POST', url, data, role='editor')
        self.error('POST', '/api/content/delete', dict(kind='point', id='p'), role='editor')
        pack = self.json_request('GET', '/api/cloze/unit', role='student')
        self.assertEqual([t['id'] for t in pack['blanks'][0]['preferred']], ['B'])
        self.assertEqual([t['id'] for t in pack['blanks'][0]['others']], ['C', 'D'])
        attempt = dict(requestId='abc', lessonId='unit', revision=pack['revision'], answers=['E'])
        self.error('POST', submit, attempt, role='student')
        attempt['answers'] = ['B']
        self.assertEqual(self.json_request('POST', submit, attempt, role='student'), dict(correct=0, total=1))
        self.error('POST', submit, {**attempt, 'answers': ['A']}, role='student')
        saved['lessons'][0]['published'] = False
        self.json_request('POST', url, saved, role='editor')
        self.error('GET', '/api/cloze/unit', role='student', status=404)
        self.error('POST', submit, {**attempt, 'requestId': 'new'}, role='student', status=409)
        self.json_request('POST', submit, attempt, role='student')
        rows = self.json_request('GET', teacher, role='teacher')['attempts']
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['mistakes'][0]['chosen'], 'B')
        self.assertFalse(self.json_request('GET', teacher + '?className=unknown', role='teacher')['attempts'])

    def test_public_routes_and_head_hide_answers_and_drafts(self) -> None:
        health = self.json_request("GET", "/health")
        self.assertEqual(health, {"ok": True, "service": "vps", "version": "0.2"})
        listing = self.json_request("GET", "/api/sets", cache="public, max-age=30")
        self.assertEqual([item["id"] for item in listing["sets"]], ["http-set"])
        meta = listing["sets"][0]
        self.assertTrue({
            "id", "weekKey", "title", "subtitle", "libraryId", "bankId", "durationSec", "totalScore",
            "questionCount", "levels", "published", "revision",
        }.issubset(meta))
        self.assertEqual((meta["questionCount"], meta["totalScore"], meta["published"]), (4, 100, True))
        self.assertRegex(meta["revision"], r"^[a-f0-9]{64}$")
        banks = self.json_request("GET", "/api/banks", cache="public, max-age=30")["banks"]
        self.assertEqual(banks[0]["libraries"][0]["sets"], [meta])
        play = self.json_request("GET", "/api/sets/http-set/play", cache="public, max-age=30")
        self.assertEqual({key: value for key, value in play.items() if key != "questions"}, meta)
        for question in play["questions"]:
            self.assertNotIn("answer", question)
            self.assertNotIn("explanation", question)
        for path in ("/health", "/api/sets", "/api/banks", "/api/sets/http-set/play"):
            with self.subTest(path=path):
                get_status, get_headers, body = self.request("GET", path)
                status, headers, head = self.request("HEAD", path)
                self.assertEqual((status, head), (get_status, b""))
                self.assertEqual(headers["content-length"], str(len(body)))
                self.assertEqual(headers["cache-control"], get_headers["cache-control"])
        for path in ("/api/sets/http-draft/play", "/api/sets/missing/play"):
            self.error("GET", path, status=404, message="题集不存在")

    def test_unknown_and_legacy_routes_are_json_404(self) -> None:
        for path in ("/missing", "/api/sets/http-set", "/api/stats", "/api/internal", "/api/internal/sets"):
            with self.subTest(path=path):
                self.error("GET", path, status=404, message="接口不存在")
                self.error("POST", path, {}, status=404, message="接口不存在")
        for path in ("/api/auth/register", "/api/auth/missing", "/api/content/missing", "/api/teacher/missing"):
            with self.subTest(path=path):
                self.error("POST", path, {}, role="admin", status=404)
        self.error("GET", "/api/content/sets/missing", role="editor", status=404)

    def test_login_and_me_preserve_all_four_roles(self) -> None:
        for role in ("student", "teacher", "editor", "admin"):
            with self.subTest(role=role):
                session = self.login(role)
                self.assertEqual(session["user"], self.users[role])
                self.assertEqual(set(session["user"]), {"id", "studentNo", "name", "className", "role", "showStudentNo"})
                self.assertEqual(self.json_request("GET", "/api/auth/me", token=session["token"]), {"user": self.users[role]})
                status, headers, body = self.request("HEAD", "/api/auth/me", token=session["token"])
                self.assertEqual((status, body, headers["cache-control"]), (200, b"", "no-store"))

    def test_every_private_route_requires_bearer_login(self) -> None:
        for method, paths in (("GET", PRIVATE_GET), ("POST", PRIVATE_POST)):
            for path in paths:
                with self.subTest(method=method, path=path):
                    self.error(method, path, {} if method == "POST" else None, status=401)
        for authorization in ("", "Basic invalid", "Bearer invalid", "Bearer ", "bearer invalid"):
            with self.subTest(authorization=authorization):
                self.error("GET", "/api/auth/me", headers={"Authorization": authorization}, status=401)
        self.error("GET", "/api/auth/me", role="student", extra_headers=[
            ("Authorization", f"Bearer {self.token('student')}"),
        ], status=401)
        self.error("GET", "/api/content/catalog", headers={"X-Content-Key": "legacy", "X-Teacher-Code": "legacy"}, status=401)

    def test_role_matrix_for_teacher_and_content_routes(self) -> None:
        for role in ("student", "teacher", "editor", "admin"):
            for paths, permitted in ((TEACHER_GET, {"teacher", "admin"}), (CONTENT_GET, {"editor", "admin"})):
                for path in paths:
                    with self.subTest(role=role, method="GET", path=path):
                        self.json_request("GET", path, role=role, status=200 if role in permitted else 403)
            for paths, permitted in ((TEACHER_POST, {"teacher", "admin"}), (CONTENT_POST, {"editor", "admin"})):
                for path in paths:
                    with self.subTest(role=role, method="POST", path=path):
                        allowed_status = 413 if path == "/api/content/upload-image" else 400
                        self.error("POST", path, {}, role=role, status=allowed_status if role in permitted else 403)

    def test_profile_only_changes_name_and_student_number_visibility(self) -> None:
        original = self.users["student"]
        result = self.json_request("POST", "/api/auth/profile", {
            "name": "新姓名", "showStudentNo": True, "id": "forged", "studentNo": "forged",
            "role": "admin", "className": "伪造班级",
        }, role="student")
        expected = {**original, "name": "新姓名", "showStudentNo": True}
        self.assertEqual(result, {"user": expected})
        self.assertEqual(self.json_request("GET", "/api/auth/me", role="student"), result)
        self.error("GET", "/api/content/catalog", role="student", status=403)
        for payload in ({"showStudentNo": "true"}, {"name": ""}, {"name": "\x00"}):
            with self.subTest(payload=payload):
                self.error("POST", "/api/auth/profile", payload, role="student")
        self.assertEqual(self.json_request("GET", "/api/auth/me", role="student"), {"user": expected})

    def test_logout_revokes_only_the_current_token(self) -> None:
        first, second = self.login(), self.login()
        self.assertEqual(self.json_request("POST", "/api/auth/logout", {}, token=first["token"]), {"ok": True})
        self.error("GET", "/api/auth/me", token=first["token"], status=401)
        self.json_request("GET", "/api/auth/me", token=second["token"])

    def test_password_change_keeps_current_token_and_revokes_other_sessions(self) -> None:
        first, second = self.login(), self.login()
        other = self.token("other")
        self.error("POST", "/api/auth/password", {"oldPassword": "wrong", "newPassword": "Changed-password-1"}, token=first["token"])
        self.assertEqual(self.json_request("POST", "/api/auth/password", {
            "oldPassword": PASSWORD, "newPassword": "Changed-password-1",
        }, token=first["token"]), {"ok": True})
        self.json_request("GET", "/api/auth/me", token=first["token"])
        self.error("GET", "/api/auth/me", token=second["token"], status=401)
        self.json_request("GET", "/api/auth/me", token=other)
        self.error("POST", "/api/auth/login", {"studentNo": self.users["student"]["studentNo"], "password": PASSWORD})
        self.login(password="Changed-password-1")

    def test_teacher_creates_single_and_batch_students_without_role_escalation(self) -> None:
        payload = {"studentNo": "single-student", "name": "新学生", "className": "三班", "password": PASSWORD}
        created = self.json_request("POST", "/api/teacher/students", payload, role="teacher")
        self.assertEqual((len(created["created"]), created["errors"]), (1, []))
        self.assertEqual(created["created"][0]["role"], "student")
        self.error("POST", "/api/teacher/students", {**payload, "studentNo": "escalated", "role": "admin"}, role="teacher")
        batch = self.json_request("POST", "/api/teacher/students", {"students": [
            {**payload, "studentNo": "batch-student"}, payload,
            {**payload, "studentNo": "batch-staff", "role": "teacher"}, None,
        ]}, role="admin")
        self.assertEqual([user["studentNo"] for user in batch["created"]], ["batch-student"])
        self.assertEqual([error["studentNo"] for error in batch["errors"]], ["single-student", "batch-staff", ""])
        for error in batch["errors"]:
            self.assertEqual(set(error), {"studentNo", "error"})
            self.assertTrue(error["error"])
        students = self.json_request("GET", "/api/teacher/students", role="teacher")["students"]
        self.assertEqual({user["studentNo"] for user in students}, {"20260001", "20260005", "single-student", "batch-student"})
        self.assertTrue(all(user["role"] == "student" for user in students))
        self.json_request("POST", "/api/auth/login", {"studentNo": "batch-student", "password": PASSWORD})
        for value in ([], None, "invalid", [{}] * 201):
            with self.subTest(batch_type=type(value).__name__):
                self.error("POST", "/api/teacher/students", {"students": value}, role="teacher")

    def test_teacher_reset_revokes_student_sessions_but_cannot_reset_staff(self) -> None:
        first, second = self.login(), self.login()
        payload = {"id": self.users["student"]["id"], "password": "Reset-password-1"}
        self.assertEqual(self.json_request("POST", "/api/teacher/students/reset-password", payload, role="teacher"), {"ok": True})
        for session in (first, second):
            self.error("GET", "/api/auth/me", token=session["token"], status=401)
        self.login(password="Reset-password-1")
        for role in ("teacher", "editor", "admin"):
            with self.subTest(target_role=role):
                self.error("POST", "/api/teacher/students/reset-password", {**payload, "id": self.users[role]["id"]}, role="admin")
                self.json_request("GET", "/api/auth/me", role=role)

    def test_teacher_sets_include_drafts_unpublished_and_historical_sets(self) -> None:
        expected = {"sets": [
            {"id": "http-draft", "title": "HTTP 测试题集", "published": False},
            {"id": "http-set", "title": "HTTP 测试题集", "published": True},
        ]}
        for role in ("teacher", "admin"):
            with self.subTest(role=role):
                self.assertEqual(self.json_request("GET", "/api/teacher/sets", role=role), expected)
        session = self.start()
        self.json_request("POST", "/api/submit", {"sessionId": session["sessionId"]}, role="student")
        self.json_request("POST", "/api/content/unpublish", {"id": "http-set"}, role="editor")
        expected["sets"][1]["published"] = False
        self.assertEqual(self.json_request("GET", "/api/sets", cache="public, max-age=30"), {"sets": []})
        for role in ("teacher", "admin"):
            self.assertEqual(self.json_request("GET", "/api/teacher/sets", role=role), expected)
        self.sql("DELETE FROM set_questions WHERE set_id=?", ("http-set",))
        self.sql("DELETE FROM sets WHERE id=?", ("http-set",))
        self.error("GET", "/api/content/sets/http-set", role="editor", status=404)
        for role in ("teacher", "admin"):
            self.assertEqual(self.json_request("GET", "/api/teacher/sets", role=role), expected)
        attempts = self.json_request("GET", "/api/teacher/attempts?set=http-set", role="teacher")["attempts"]
        self.assertEqual([attempt["id"] for attempt in attempts], [session["sessionId"]])

    def test_invalid_login_rate_limit_and_expired_token_return_json_errors(self) -> None:
        payload = {"studentNo": "unknown-http-user", "password": "incorrect"}
        for _ in range(5):
            self.error("POST", "/api/auth/login", payload, message="学号或密码错误")
        self.error("POST", "/api/auth/login", payload, status=429, message="登录尝试过于频繁，请稍后重试")
        token = self.token()
        self.sql("UPDATE sessions SET expires_at=0 WHERE token_hash=?", (hashlib.sha256(token.encode("ascii")).hexdigest(),))
        self.error("GET", "/api/auth/me", token=token, status=401)

    def test_content_entity_create_read_rename_and_delete_for_editor_and_admin(self) -> None:
        for role in ("editor", "admin"):
            entities = (
                ("bank", "banks", {"id": f"{role}-bank", "name": "新题库"}),
                ("library", "libraries", {"id": f"{role}-lib", "bankId": f"{role}-bank", "name": "新题集库"}),
                ("pointSet", "point-sets", {"id": f"{role}-ps", "bankId": f"{role}-bank", "name": "新考点集"}),
                ("point", "points", {"id": f"{role}-point", "pointSetId": f"{role}-ps", "name": "新考点"}),
            )
            for kind, route, payload in entities:
                with self.subTest(role=role, kind=kind):
                    self.assertEqual(self.json_request("POST", f"/api/content/{route}", payload, role=role), payload)
                    renamed = {**payload, "name": f"重命名-{kind}"}
                    self.assertEqual(self.json_request("POST", f"/api/content/{route}", renamed, role=role), renamed)
            catalog = self.json_request("GET", "/api/content/catalog", role=role)
            self.assertEqual(set(catalog), {"banks", "pointSets", "points", "sets"})
            bank = next(item for item in catalog["banks"] if item["id"] == f"{role}-bank")
            self.assertEqual(bank["name"], "重命名-bank")
            self.assertEqual(bank["libraries"][0]["name"], "重命名-library")
            self.assertIn({"id": f"{role}-ps", "bankId": f"{role}-bank", "name": "重命名-pointSet"}, catalog["pointSets"])
            self.assertIn({"id": f"{role}-point", "pointSetId": f"{role}-ps", "name": "重命名-point"}, catalog["points"])
            for kind, entity_id in (("bank", f"{role}-bank"), ("pointSet", f"{role}-ps")):
                self.error("POST", "/api/content/delete", {"kind": kind, "id": entity_id}, role=role)
            for kind, _, payload in reversed(entities):
                deletion = {"kind": kind, "id": payload["id"]}
                self.assertEqual(self.json_request("POST", "/api/content/delete", deletion, role=role), {"ok": True})
                self.error("POST", "/api/content/delete", deletion, role=role, status=404)
            catalog = self.json_request("GET", "/api/content/catalog", role=role)
            self.assertNotIn(f"{role}-bank", [item["id"] for item in catalog["banks"]])
            self.assertNotIn(f"{role}-ps", [item["id"] for item in catalog["pointSets"]])
            self.assertNotIn(f"{role}-point", [item["id"] for item in catalog["points"]])

    def test_question_create_update_search_and_reference_guards(self) -> None:
        self.json_request("POST", "/api/content/point-sets", {"id": "http-points", "bankId": "bank_bio", "name": "考点集"}, role="editor")
        self.json_request("POST", "/api/content/points", {"id": "http-point", "pointSetId": "http-points", "name": "专属考点"}, role="editor")
        question = {**set_payload()["questions"][0], "id": "standalone-q", "knowledgeIds": ["http-point"]}
        created = self.json_request("POST", "/api/content/questions", question, role="editor")
        self.assertEqual({key: value for key, value in created.items() if key != "revision"}, {**question, "knowledge": ["细胞", "专属考点"]})
        self.assertRegex(created["revision"], r"^[a-f0-9]{64}$")
        current = self.json_request("GET", "/api/content/questions?q=standalone-q", role="admin")["questions"][0]
        self.assertEqual(current, created)
        update = {**current, "stem": "包含 100%_ 的更新题干", "answer": "D"}
        changed = self.json_request("POST", "/api/content/questions", update, role="admin")
        self.assertEqual({key: value for key, value in changed.items() if key != "revision"}, {key: value for key, value in update.items() if key != "revision"})
        self.assertRegex(changed["revision"], r"^[a-f0-9]{64}$")
        self.assertNotEqual(changed["revision"], created["revision"])
        for query in ("专属考点", "100%_", "standalone-q"):
            path = "/api/content/questions?" + urllib.parse.urlencode({"bank": "bank_bio", "q": query})
            self.assertEqual(self.json_request("GET", path, role="editor"), {"questions": [changed]})
        self.assertEqual(self.json_request("GET", "/api/content/questions?bank=missing", role="editor"), {"questions": []})
        self.error("POST", "/api/content/delete", {"kind": "point", "id": "http-point"}, role="editor")
        self.error("POST", "/api/content/delete", {"kind": "library", "id": "lib_weekly"}, role="editor")
        self.error("POST", "/api/content/questions", {**changed, "knowledgeIds": ["missing"]}, role="editor")
        self.assertEqual(self.json_request("GET", "/api/content/questions?q=standalone-q", role="editor"), {"questions": [changed]})
        current = self.json_request("GET", "/api/content/questions?q=standalone-q", role="editor")["questions"][0]
        detached = {**current, "knowledgeIds": [], "knowledge": ["细胞"]}
        self.json_request("POST", "/api/content/questions", detached, role="editor")
        self.json_request("POST", "/api/content/delete", {"kind": "point", "id": "http-point"}, role="editor")

    def test_draft_publish_revision_update_unpublish_and_republish(self) -> None:
        payload = set_payload("lifecycle")
        payload["published"] = False
        payload["questions"][0]["answer"] = ""
        draft = self.json_request("POST", "/api/content/publish", payload, role="editor")
        self.assertFalse(draft["published"])
        self.error("GET", "/api/sets/lifecycle/play", status=404)
        full = self.json_request("GET", "/api/content/sets/lifecycle", role="editor")
        self.assertEqual(full["questions"][0]["answer"], "")
        self.assertIn("lifecycle", [item["id"] for item in self.json_request("GET", "/api/content/catalog", role="editor")["sets"]])
        payload = deepcopy(full)
        payload["published"] = True
        self.error("POST", "/api/content/publish", payload, role="editor", message="答案必须为 A、B、C、D 之一")
        self.assertEqual(self.json_request("GET", "/api/content/sets/lifecycle", role="editor"), full)
        payload = self.json_request("GET", "/api/content/sets/lifecycle", role="editor")
        payload["published"] = True
        payload["questions"][0]["answer"] = "A"
        published = self.json_request("POST", "/api/content/publish", payload, role="editor")
        self.assertTrue(published["published"])
        payload = self.json_request("GET", "/api/content/sets/lifecycle", role="editor")
        self.assertEqual(self.json_request("POST", "/api/content/publish", payload, role="editor"), published)
        play = self.json_request("GET", "/api/sets/lifecycle/play", cache="public, max-age=30")
        self.assertEqual(play["revision"], published["revision"])
        current = self.json_request("GET", "/api/content/questions?q=lifecycle-q1", role="editor")["questions"][0]
        changed = {**current, "answer": "D", "stem": "已更新题干"}
        self.json_request("POST", "/api/content/questions", changed, role="editor")
        updated = self.json_request("GET", "/api/content/sets/lifecycle", role="editor")
        self.assertNotEqual(updated["revision"], published["revision"])
        self.assertEqual(self.json_request("POST", "/api/content/unpublish", {"id": "lifecycle"}, role="editor"), {"ok": True})
        self.error("GET", "/api/sets/lifecycle/play", status=404)
        payload = self.json_request("GET", "/api/content/sets/lifecycle", role="editor")
        self.assertFalse(payload["published"])
        self.assertNotIn("lifecycle", [item["id"] for item in self.json_request("GET", "/api/sets", cache="public, max-age=30")["sets"]])
        payload["published"] = True
        self.json_request("POST", "/api/content/publish", payload, role="admin")
        self.json_request("GET", "/api/sets/lifecycle/play", cache="public, max-age=30")
        republished = self.json_request("GET", "/api/content/sets/lifecycle", role="admin")
        self.assertEqual(republished, updated)
        self.error("POST", "/api/content/unpublish", {"id": "missing"}, role="editor", status=404)

    def test_publish_is_atomic_and_reused_questions_keep_set_local_fields(self) -> None:
        original = self.json_request("GET", "/api/content/sets/http-set", role="editor")
        invalid = deepcopy(original)
        invalid["questions"][0]["stem"] = "不得写入"
        invalid["questions"][-1]["knowledgeIds"] = ["missing"]
        self.error("POST", "/api/content/publish", invalid, role="editor", message="考点不存在或不属于该题库")
        self.assertEqual(self.json_request("GET", "/api/content/sets/http-set", role="editor"), original)
        reused = self.json_request("GET", "/api/content/sets/http-set", role="editor")
        reused.pop("revision")
        reused.update(id="reused", weekKey="reused")
        for number, question in enumerate(reused["questions"], 101):
            question.update(number=number, level="重排", score=7)
        self.json_request("POST", "/api/content/publish", reused, role="editor")
        self.assertEqual(self.json_request("GET", "/api/content/sets/http-set", role="editor"), original)
        current = self.json_request("GET", "/api/content/sets/reused", role="editor")
        self.assertEqual([(question["number"], question["level"], question["score"]) for question in current["questions"]], [(number, "重排", 7) for number in range(101, 105)])
        self.assertEqual(current["totalScore"], 28)
        self.assertEqual([question["revision"] for question in current["questions"]], [question["revision"] for question in original["questions"]])

    def test_question_missing_or_stale_revision_returns_409_without_overwriting(self) -> None:
        path = "/api/content/questions?q=http-set-q1"
        original = self.json_request("GET", path, role="editor")["questions"][0]
        updated = self.json_request("POST", "/api/content/questions", {
            **original, "stem": "其他编辑已保存的题干", "answer": "D",
        }, role="admin")
        self.assertNotEqual(updated["revision"], original["revision"])
        current_set = self.json_request("GET", "/api/content/sets/http-set", role="editor")
        catalog = self.json_request("GET", "/api/content/catalog", role="editor")
        for revision in (None, original["revision"]):
            with self.subTest(revision=revision):
                rejected = {**updated, "stem": "不得覆盖的旧编辑", "answer": "B"}
                rejected.pop("revision")
                if revision is not None:
                    rejected["revision"] = revision
                self.error("POST", "/api/content/questions", rejected, role="editor", status=409,
                           message="题目 http-set-q1 的 revision 缺失或已过期，请重新加载后重试")
                self.assertEqual(self.json_request("GET", path, role="editor"), {"questions": [updated]})
                self.assertEqual(self.json_request("GET", "/api/content/sets/http-set", role="editor"), current_set)
                self.assertEqual(self.json_request("GET", "/api/content/catalog", role="editor"), catalog)

    def test_set_missing_or_stale_revision_returns_409_without_overwriting(self) -> None:
        path = "/api/content/sets/http-set"
        original = self.json_request("GET", path, role="editor")
        updated = self.json_request("POST", "/api/content/publish", {
            **original, "title": "其他编辑已保存的题集",
        }, role="admin")
        self.assertNotEqual(updated["revision"], original["revision"])
        questions = self.json_request("GET", "/api/content/questions", role="editor")
        catalog = self.json_request("GET", "/api/content/catalog", role="editor")
        for revision in (None, original["revision"]):
            with self.subTest(revision=revision):
                rejected = deepcopy(updated)
                rejected.update(title="不得覆盖的旧题集", published=False)
                rejected["questions"][0]["stem"] = "不得写入的题干"
                rejected.pop("revision")
                if revision is not None:
                    rejected["revision"] = revision
                self.error("POST", "/api/content/publish", rejected, role="editor", status=409,
                           message="题集 http-set 的 revision 缺失或已过期，请重新加载后重试")
                self.assertEqual(self.json_request("GET", path, role="editor"), updated)
                self.assertEqual(self.json_request("GET", "/api/content/questions", role="editor"), questions)
                self.assertEqual(self.json_request("GET", "/api/content/catalog", role="editor"), catalog)

    def test_reused_question_missing_or_stale_revision_returns_409_without_creating_set(self) -> None:
        original = self.json_request("GET", "/api/content/sets/http-set", role="editor")
        question = original["questions"][-1]
        self.json_request("POST", "/api/content/questions", {
            **question, "stem": "其他编辑已保存的共享题", "answer": "A",
        }, role="admin")
        current = self.json_request("GET", "/api/content/sets/http-set", role="editor")
        self.assertNotEqual(current["questions"][-1]["revision"], question["revision"])
        questions = self.json_request("GET", "/api/content/questions", role="editor")
        catalog = self.json_request("GET", "/api/content/catalog", role="editor")
        for revision in (None, question["revision"]):
            with self.subTest(revision=revision):
                reused = deepcopy(current)
                reused.pop("revision")
                reused.update(id="rejected-reused", weekKey="rejected-reused")
                reused["questions"][0]["stem"] = "不得写入的前置题目"
                reused["questions"][-1].pop("revision")
                if revision is not None:
                    reused["questions"][-1]["revision"] = revision
                self.error("POST", "/api/content/publish", reused, role="editor", status=409,
                           message="题目 http-set-q4 的 revision 缺失或已过期，请重新加载后重试")
                self.error("GET", "/api/content/sets/rejected-reused", role="editor", status=404)
                self.assertEqual(self.json_request("GET", "/api/content/sets/http-set", role="editor"), current)
                self.assertEqual(self.json_request("GET", "/api/content/questions", role="editor"), questions)
                self.assertEqual(self.json_request("GET", "/api/content/catalog", role="editor"), catalog)

    def test_invalid_content_payloads_return_400_without_mutating_content(self) -> None:
        before = self.json_request("GET", "/api/content/catalog", role="editor")
        current = self.json_request("GET", "/api/content/sets/http-set", role="editor")
        for route, payload in (
            ("banks", {"id": "../bad", "name": "非法"}),
            ("libraries", {"id": "bad-lib", "bankId": "missing", "name": "非法"}),
            ("point-sets", {"id": "bad-ps", "bankId": "missing", "name": "非法"}),
            ("points", {"id": "bad-point", "pointSetId": "missing", "name": "非法"}),
            ("delete", {"kind": "question", "id": "http-set-q1"}),
            ("questions", {**current["questions"][0], "type": "essay"}),
            ("questions", {**current["questions"][0], "score": True}),
            ("publish", {**current, "published": "true"}),
            ("publish", {**current, "questions": []}),
        ):
            with self.subTest(route=route, kind=next(iter(payload))):
                self.error("POST", f"/api/content/{route}", payload, role="editor")
        self.assertEqual(self.json_request("GET", "/api/content/catalog", role="editor"), before)
        self.assertEqual(self.json_request("GET", "/api/content/sets/http-set", role="editor"), current)

    def test_image_upload_serving_head_and_traversal_protection(self) -> None:
        blob = png_bytes()
        payload = {"fileName": "图像.png", "contentBase64": base64.b64encode(blob).decode("ascii")}
        uploaded = self.json_request("POST", "/api/content/upload-image", payload, role="editor")
        self.assertEqual(uploaded, {"image": f"/assets/uploads/{hashlib.sha256(blob).hexdigest()}.png"})
        self.assertEqual(self.json_request("POST", "/api/content/upload-image", payload, role="admin"), uploaded)
        status, headers, body = self.request("GET", uploaded["image"])
        self.assertEqual((status, body), (200, blob))
        self.assertEqual(headers["content-type"], "image/png")
        self.assertEqual(headers["cache-control"], "public, max-age=86400")
        self.assertEqual(headers["access-control-allow-origin"], ORIGINS[0])
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        status, headers, body = self.request("HEAD", uploaded["image"])
        self.assertEqual((status, body, headers["content-length"]), (200, b"", str(len(blob))))
        for path in ("/assets/uploads/missing.png", "/assets/../bq.sqlite3", "/assets/%2e%2e/bq.sqlite3", "/assets/uploads/%2e%2e%2fbq.sqlite3"):
            with self.subTest(path=path):
                self.error("GET", path, status=404)

    def test_docx_import_returns_unpublished_questions_warnings_and_real_image(self) -> None:
        result = self.json_request("POST", "/api/content/import-docx", {
            "setId": "imported", "fileName": "试卷.docx", "contentBase64": base64.b64encode(docx_bytes()).decode("ascii"),
        }, role="editor")
        self.assertEqual(set(result), {"setId", "questions", "warnings"})
        self.assertEqual(result["setId"], "imported")
        self.assertEqual([question["id"] for question in result["questions"]], ["imported-q1", "imported-q2"])
        first, second = result["questions"]
        self.assertEqual((first["answer"], second["answer"], first["level"], second["level"]), ("A", "", "L1", "L1"))
        self.assertEqual(set(first["options"]), set("ABCD"))
        self.assertIn("第 2 题缺少答案", result["warnings"])
        self.assertNotIn("_imageFile", first)
        self.assertEqual(self.request("GET", first["image"])[2], png_bytes())
        self.error("GET", "/api/sets/imported/play", status=404)
        self.assertEqual(self.json_request("GET", "/api/content/questions?q=imported", role="editor"), {"questions": []})

    def test_docx_import_accepts_128_character_set_ids_and_generates_publishable_question_ids(self) -> None:
        content = base64.b64encode(docx_bytes()).decode("ascii")
        imported_ids = set()
        for set_id in ("d" * 128, "d" * 127 + "e"):
            with self.subTest(set_id=set_id):
                payload = {"setId": set_id, "fileName": "边界试卷.docx", "contentBase64": content}
                result = self.json_request("POST", "/api/content/import-docx", payload, role="editor")
                self.assertEqual(result["setId"], set_id)
                prefix = hashlib.sha256(set_id.encode()).hexdigest()[:16]
                qids = [question["id"] for question in result["questions"]]
                self.assertEqual(qids, [f"import-{prefix}-q{number}" for number in (1, 2)])
                self.assertTrue(imported_ids.isdisjoint(qids))
                imported_ids.update(qids)
                for question in result["questions"]:
                    self.assertRegex(question["id"], r"^[A-Za-z0-9_-]{1,128}$")
                self.assertEqual(self.request("GET", result["questions"][0]["image"])[2], png_bytes())
                self.assertEqual(self.json_request("POST", "/api/content/import-docx", payload, role="editor"), result)
                self.error("GET", f"/api/content/sets/{set_id}", role="editor", status=404)
                self.json_request("POST", "/api/content/publish", {
                    "id": set_id, "weekKey": set_id, "title": "128 字符 ID 题集", "published": False,
                    "questions": result["questions"],
                }, role="editor")
                draft = self.json_request("GET", f"/api/content/sets/{set_id}", role="editor")
                draft["published"] = True
                draft["questions"][1]["answer"] = "B"
                published = self.json_request("POST", "/api/content/publish", draft, role="editor")
                self.assertEqual([question["id"] for question in published["questions"]], qids)
                play = self.json_request("GET", f"/api/sets/{set_id}/play", cache="public, max-age=30")
                self.assertEqual(play["revision"], published["revision"])
        self.error("POST", "/api/content/import-docx", {
            "setId": "d" * 129, "fileName": "超长试卷.docx", "contentBase64": content,
        }, role="editor", message="题集 ID 格式无效")

    def test_file_import_and_image_validation_errors_are_json(self) -> None:
        for route, payload, status in (
            ("upload-image", {"fileName": "empty.png", "contentBase64": ""}, 413),
            ("upload-image", {"fileName": "bad.png", "contentBase64": "!!!!"}, 400),
            ("upload-image", {"fileName": "bad.svg", "contentBase64": base64.b64encode(b"<svg/>").decode()}, 400),
            ("upload-image", {"fileName": "bad.png", "contentBase64": base64.b64encode(b"not an image").decode()}, 400),
            ("upload-image", {"fileName": "../bad.png", "contentBase64": base64.b64encode(png_bytes()).decode()}, 400),
            ("upload-image", {"fileName": "wrong.jpg", "contentBase64": base64.b64encode(png_bytes()).decode()}, 400),
            ("import-docx", {"setId": "../bad", "contentBase64": "AAAA"}, 400),
            ("import-docx", {"setId": "bad-doc", "contentBase64": ""}, 413),
            ("import-docx", {"setId": "bad-doc", "contentBase64": "!!!!"}, 400),
            ("import-docx", {"setId": "bad-doc", "contentBase64": base64.b64encode(b"not a zip").decode()}, 400),
        ):
            with self.subTest(route=route, file=payload.get("fileName"), status=status):
                self.error("POST", f"/api/content/{route}", payload, role="editor", status=status)

    def test_practice_first_answer_lock_scoring_submit_progress_and_teacher_analysis(self) -> None:
        self.assertEqual(self.json_request("GET", "/api/me/progress?set=http-set", role="student"), {"attempts": {}, "best": 0, "history": []})
        session = self.start(userId=self.users["other"]["id"], questions=[{"id": "forged"}], score=999999)
        self.assertEqual(set(session), {"sessionId", "set", "questions"})
        self.assertEqual([question["id"] for question in session["questions"]], [f"http-set-q{number}" for number in range(1, 5)])
        for question in session["questions"]:
            self.assertNotIn("answer", question)
            self.assertNotIn("explanation", question)
        first = self.check(session, 1, "B")
        self.assertEqual(first, {
            "qid": "http-set-q1", "isCorrect": False, "userAnswer": "B", "correctAnswer": "A",
            "explanation": "第 1 题解析", "knowledge": ["细胞"], "score": 0, "currentScore": 0, "combo": 0, "comboMax": 0,
        })
        self.assertEqual(self.check(session, 1, "A"), first)
        feedback = [self.check(session, number, answer) for number, answer in ((2, " b "), (3, "C"), (4, "A"))]
        self.assertEqual([item["score"] for item in feedback], [20, 32, 0])
        self.assertEqual(feedback[-1]["currentScore"], 52)
        before = self.json_request("GET", "/api/teacher/stats?set=http-set", role="teacher")
        self.assertEqual(before["attempts"], 0)
        self.assertEqual([item["answered"] for item in before["questions"]], [1, 1, 1, 1])
        self.assertEqual(self.json_request("GET", "/api/board?set=http-set")["rows"], [])
        payload = {"sessionId": session["sessionId"], "score": 999999, "correct": 4, "total": 1, "student": self.users["other"], "answers": ["A", "B", "C", "D"]}
        result = self.json_request("POST", "/api/submit", payload, role="student")
        self.assertEqual(set(result), {"score", "baseScore", "correct", "total", "accuracy", "comboMax", "detail", "durationSec", "setId", "sessionId", "ranked"})
        self.assertEqual((result["score"], result["baseScore"], result["correct"], result["total"], result["accuracy"], result["comboMax"], result["ranked"]), (52, 50, 2, 4, 0.5, 2, True))
        self.assertEqual([detail["userAnswer"] for detail in result["detail"]], ["B", "B", "C", "A"])
        self.assertEqual([detail["score"] for detail in result["detail"]], [0, 20, 32, 0])
        self.assertGreaterEqual(result["durationSec"], 0)
        self.assertEqual(self.json_request("POST", "/api/submit", payload, role="student"), result)
        progress = self.json_request("GET", "/api/me/progress?set=http-set", role="student")
        self.assertEqual(progress["best"], 52)
        self.assertEqual(progress["attempts"]["http-set-q1"]["selected"], "B")
        self.assertEqual([item["id"] for item in progress["history"]], [session["sessionId"]])
        self.assertEqual(self.json_request("GET", "/api/me/progress?set=http-set", role="other"), {"attempts": {}, "best": 0, "history": []})
        stats = self.json_request("GET", "/api/teacher/stats?" + urllib.parse.urlencode({"set": "http-set", "className": "一班"}), role="teacher")
        self.assertEqual((stats["attempts"], stats["students"], stats["avgScore"], stats["maxScore"], stats["minScore"]), (1, 1, 50, 50, 50))
        self.assertEqual([item["accuracy"] for item in stats["questions"]], [0, 1, 1, 0])
        self.assertEqual(next(item for item in stats["knowledge"] if item["name"] == "细胞")["accuracy"], 0.5)
        attempts = self.json_request("GET", "/api/teacher/attempts?set=http-set", role="teacher")["attempts"]
        self.assertEqual(len(attempts), 1)
        self.assertEqual((attempts[0]["id"], attempts[0]["studentNo"], attempts[0]["baseScore"]), (session["sessionId"], self.users["student"]["studentNo"], 50))
        query = urllib.parse.urlencode({"set": "http-set", "className": "二班"})
        self.assertEqual(self.json_request("GET", "/api/teacher/attempts?" + query, role="admin"), {"attempts": []})
        self.assertEqual(self.json_request("GET", "/api/teacher/stats?" + query, role="admin")["attempts"], 0)

    def test_practice_ownership_membership_and_invalid_scopes(self) -> None:
        session = self.start()
        for path, payload in (
            ("/api/check", {"sessionId": session["sessionId"], "qid": "http-set-q1", "answer": "A"}),
            ("/api/submit", {"sessionId": session["sessionId"]}),
        ):
            self.error("POST", path, payload, role="other", message="练习会话不存在")
        for payload in (
            {"setId": "missing"}, {"setId": "http-draft"}, {"mode": "invalid"},
            {"mode": "ranked", "level": "L1"}, {"mode": "practice", "level": "missing"},
            {"requestId": ""}, {"setId": None},
        ):
            with self.subTest(payload=payload):
                self.error("POST", "/api/practice/start", {"setId": "http-set", **payload}, role="student")
        for qid, answer in (("missing", "A"), ("http-draft-q1", "A"), ("http-set-q1", "E"), ("http-set-q1", None)):
            with self.subTest(qid=qid, answer=answer):
                self.error("POST", "/api/check", {"sessionId": session["sessionId"], "qid": qid, "answer": answer}, role="student")
        self.error("POST", "/api/submit", {"sessionId": "missing"}, role="student")
        self.error("GET", "/api/me/progress", role="student")
        self.error("GET", "/api/board?scope=invalid&set=http-set")

    def test_partial_submission_locks_unanswered_questions(self) -> None:
        session = self.start()
        first = self.check(session, 1, "A")
        self.check(session, 2, "B")
        result = self.json_request("POST", "/api/submit", {"sessionId": session["sessionId"]}, role="student")
        self.assertEqual((result["score"], result["baseScore"], result["correct"], result["total"], result["accuracy"]), (32, 30, 2, 4, 0.5))
        self.assertEqual([item["userAnswer"] for item in result["detail"]], ["A", "B", "", ""])
        self.error("POST", "/api/check", {"sessionId": session["sessionId"], "qid": "http-set-q3", "answer": "C"}, role="student", message="练习已交卷")
        self.assertEqual(self.check(session, 1, "B"), first)

    def test_practice_modes_and_levels_stay_off_the_board_for_all_roles(self) -> None:
        for role in ("student", "teacher", "editor", "admin"):
            with self.subTest(role=role):
                session = self.start(role=role, mode="practice", level="L1")
                self.assertEqual([question["id"] for question in session["questions"]], ["http-set-q1", "http-set-q2"])
                self.check(session, 1, "A", role=role)
                result = self.json_request("POST", "/api/submit", {"sessionId": session["sessionId"]}, role=role)
                self.assertEqual((result["ranked"], result["total"]), (False, 2))
                progress = self.json_request("GET", "/api/me/progress?set=http-set", role=role)
                self.assertEqual(progress["best"], 0)
                self.assertEqual((progress["history"][0]["mode"], progress["history"][0]["level"]), ("practice", "L1"))
        full = self.start(mode="practice")
        self.assertEqual(len(full["questions"]), 4)
        self.assertFalse(self.json_request("POST", "/api/submit", {"sessionId": full["sessionId"]}, role="student")["ranked"])
        self.assertEqual(self.json_request("GET", "/api/board?scope=week&set=http-set"), {"rows": []})
        self.assertEqual(self.json_request("GET", "/api/board?scope=total"), {"rows": []})

    def test_concurrent_start_check_and_submit_are_idempotent(self) -> None:
        self.token()
        payload = {"setId": "http-set", "mode": "ranked", "requestId": "concurrent-http"}
        with ThreadPoolExecutor(max_workers=4) as executor:
            sessions = list(executor.map(lambda _: self.json_request("POST", "/api/practice/start", payload, role="student"), range(4)))
        self.assertTrue(all(session == sessions[0] for session in sessions))
        session = sessions[0]
        with ThreadPoolExecutor(max_workers=4) as executor:
            answers = list(executor.map(lambda _: self.check(session, 1, "A"), range(4)))
        self.assertTrue(all(answer == answers[0] for answer in answers))
        self.assertEqual(answers[0]["score"], 10)
        with ThreadPoolExecutor(max_workers=4) as executor:
            results = list(executor.map(lambda _: self.json_request("POST", "/api/submit", {"sessionId": session["sessionId"]}, role="student"), range(4)))
        self.assertTrue(all(result == results[0] for result in results))
        self.assertEqual(results[0]["score"], 10)
        self.assertEqual(len(self.json_request("GET", "/api/teacher/attempts", role="teacher")["attempts"]), 1)
        self.error("POST", "/api/practice/start", {**payload, "mode": "practice"}, role="student")

    def test_practice_snapshots_and_tokens_survive_edits_unpublishing_and_restart(self) -> None:
        payload = {"setId": "http-set", "mode": "ranked", "requestId": "snapshot-http"}
        session = self.json_request("POST", "/api/practice/start", payload, role="student")
        current = self.json_request("GET", "/api/content/questions?q=http-set-q1", role="editor")["questions"][0]
        changed = {**current, "answer": "D", "stem": "改题后的题干", "explanation": "改题后的解析"}
        self.json_request("POST", "/api/content/questions", changed, role="editor")
        self.json_request("POST", "/api/content/unpublish", {"id": "http-set"}, role="editor")
        self.error("POST", "/api/practice/start", {**payload, "requestId": "new-after-unpublish"}, role="student")
        self.assertEqual(self.json_request("POST", "/api/practice/start", payload, role="student"), session)
        feedback = self.check(session, 1, "A")
        self.assertTrue(feedback["isCorrect"])
        self.assertEqual(feedback["explanation"], "第 1 题解析")
        result = self.json_request("POST", "/api/submit", {"sessionId": session["sessionId"]}, role="student")
        self.stop_server()
        self.start_server()
        self.json_request("GET", "/api/auth/me", role="student")
        self.assertEqual(self.json_request("POST", "/api/practice/start", payload, role="student"), session)
        self.assertEqual(self.json_request("POST", "/api/submit", {"sessionId": session["sessionId"]}, role="student"), result)
        self.assertEqual(self.json_request("GET", "/api/me/progress?set=http-set", role="student")["history"][0]["id"], session["sessionId"])

    def test_board_identity_privacy_best_score_and_total_scope(self) -> None:
        for role in ("student", "other"):
            session = self.start(role=role)
            self.check(session, 1, "A", role=role)
            self.json_request("POST", "/api/submit", {"sessionId": session["sessionId"]}, role=role)
        session = self.start()
        self.check(session, 1, "A")
        self.check(session, 2, "B")
        self.json_request("POST", "/api/submit", {"sessionId": session["sessionId"]}, role="student")
        for scope in ("week&set=http-set", "total"):
            with self.subTest(scope=scope):
                path = f"/api/board?scope={scope}"
                anonymous = self.json_request("GET", path)["rows"]
                self.assertEqual([row["score"] for row in anonymous], [32, 10])
                self.assertTrue(all(not row["isMe"] and row["studentNo"] == "" for row in anonymous))
                self.assertTrue(all(set(row) == {"rank", "name", "className", "studentNo", "score", "correct", "total", "isMe"} for row in anonymous))
                authenticated = self.json_request("GET", path, role="student")["rows"]
                self.assertEqual([row["isMe"] for row in authenticated], [True, False])
        self.json_request("POST", "/api/auth/profile", {"showStudentNo": True}, role="student")
        rows = self.json_request("GET", "/api/board?set=http-set")["rows"]
        self.assertEqual([row["studentNo"] for row in rows], ["202600**", ""])
        self.assertEqual([row["rank"] for row in rows], [1, 2])
        self.json_request("POST", "/api/auth/profile", {"showStudentNo": False}, role="student")
        self.assertTrue(all(row["studentNo"] == "" for row in self.json_request("GET", "/api/board?set=http-set")["rows"]))

    def test_malformed_json_and_wrong_content_types_return_json_errors(self) -> None:
        for raw in (b"", b"{", b"\xff", b"[]", b"null", b'"text"', b"42", b'{"value":NaN}', b'{"value":Infinity}', b'{"value":-Infinity}'):
            with self.subTest(raw=raw):
                self.error("POST", "/api/auth/login", raw=raw)
        for content_type in (None, "text/plain", "application/x-www-form-urlencoded"):
            with self.subTest(content_type=content_type):
                self.error("POST", "/api/auth/login", raw=b"{}", headers={"Content-Type": content_type}, status=415)
        self.error("POST", "/api/auth/login", raw=b"{}", headers={"Content-Type": "application/json; charset=utf-8"}, message="学号或密码错误")
        self.error("POST", "/api/auth/profile", raw=b"[]", role="student", message="请求必须是 JSON 对象")

    def test_request_framing_body_limit_and_incomplete_body_return_json_errors(self) -> None:
        for value in (None, "invalid", "-1", "+2"):
            with self.subTest(length=value):
                self.error("POST", "/api/auth/login", raw=b"{}", headers={"Content-Length": value}, message="请求长度无效")
        self.error("POST", "/api/auth/login", raw=b"{}", extra_headers=[("Content-Length", "2")], message="请求长度无效")
        self.error("POST", "/api/auth/login", raw=b"0\r\n\r\n", headers={"Transfer-Encoding": "chunked", "Content-Length": None}, message="不支持分块请求体")
        self.error("POST", "/api/auth/login", raw=b"{}", headers={"Content-Length": str(MAX_BODY + 1)}, status=413, message="请求内容超过限制")
        self.error("POST", "/api/auth/login", raw=b"{}", headers={"Content-Length": "10"}, shutdown_write=True, message="请求内容不完整")
        self.json_request("GET", "/health")

    def test_storage_faults_have_sanitized_500_and_503_json_bodies(self) -> None:
        session = self.start()
        self.sql("UPDATE practice_questions SET question_json='[]' WHERE session_id=? AND qid=?", (session["sessionId"], "http-set-q1"))
        self.error("POST", "/api/check", {"sessionId": session["sessionId"], "qid": "http-set-q1", "answer": "A"}, role="student", status=500, message="服务暂不可用")
        self.sql("ALTER TABLE users RENAME TO unavailable_users")
        try:
            self.error("GET", "/api/auth/me", role="student", status=503, message="数据服务繁忙，请稍后重试")
        finally:
            self.sql("ALTER TABLE unavailable_users RENAME TO users")
        self.json_request("GET", "/api/auth/me", role="student")
        self.json_request("GET", "/health")

    def test_all_configured_origins_receive_cors_on_success_errors_and_preflight(self) -> None:
        for origin in ORIGINS:
            for method, path, payload, expected in (
                ("GET", "/api/sets", None, 200), ("HEAD", "/api/sets", None, 200),
                ("GET", "/api/auth/me", None, 200), ("POST", "/api/auth/profile", {}, 200),
                ("GET", "/missing", None, 404), ("POST", "/api/auth/login", {}, 400),
                ("OPTIONS", "/api/practice/start", None, 204),
            ):
                with self.subTest(origin=origin, method=method, path=path):
                    status, headers, body = self.request(method, path, payload, origin=origin, role="student", headers={
                        "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "Content-Type, Authorization",
                    })
                    self.assertEqual(status, expected)
                    self.assertEqual(headers.get("access-control-allow-origin"), origin)
                    self.assertEqual({part.strip() for part in headers["access-control-allow-headers"].split(",")}, {"Content-Type", "Authorization"})
                    self.assertEqual({part.strip() for part in headers["access-control-allow-methods"].split(",")}, {"GET", "HEAD", "POST", "OPTIONS"})
                    self.assertEqual(headers.get("vary"), "Origin")
                    self.assertNotIn("access-control-allow-credentials", headers)
                    if method in ("HEAD", "OPTIONS"):
                        self.assertEqual(body, b"")
                    if method == "OPTIONS":
                        self.assertEqual((headers["content-length"], headers["cache-control"]), ("0", "no-store"))

    def test_disallowed_origins_are_rejected_without_cors_or_side_effects(self) -> None:
        token = self.token()
        for origin in ("https://unknown.http.test", "null", ORIGINS[0] + "/", ORIGINS[0] + ".evil.test", "http://student.http.test"):
            for method, path, payload in (("GET", "/api/sets", None), ("POST", "/api/auth/profile", {"name": "不得修改"}), ("OPTIONS", "/api/sets", None)):
                with self.subTest(origin=origin, method=method):
                    status, headers, body = self.request(method, path, payload, token=token, origin=origin)
                    self.assertEqual(status, 403)
                    self.assertEqual(json.loads(body), {"error": "来源不允许"})
                    self.assertEqual(headers["cache-control"], "no-store")
                    self.assertEqual(headers["vary"], "Origin")
                    self.assertNotIn("access-control-allow-origin", headers)
                    self.assertNotIn("access-control-allow-credentials", headers)
        self.assertEqual(self.json_request("GET", "/api/auth/me", token=token)["user"]["name"], self.users["student"]["name"])
        self.json_request("GET", "/health", origin=None)
        status, headers, _ = self.request("GET", "/api/sets", origin=None)
        self.assertEqual(status, 200)
        self.assertNotIn("access-control-allow-origin", headers)

    def test_worker_key_is_required_on_health_assets_options_and_business_routes(self) -> None:
        for method, path in (("GET", "/health"), ("GET", "/api/sets"), ("GET", "/assets/uploads/missing.png"), ("POST", "/api/auth/login"), ("OPTIONS", "/api/sets")):
            for key in (None, "wrong"):
                with self.subTest(method=method, path=path, valid_key=key is not None):
                    self.error(method, path, {} if method == "POST" else None, headers={"X-Worker-Key": key}, status=401, message="invalid worker key")
        self.error("GET", "/health", extra_headers=[("X-Worker-Key", self.worker_key)], status=401, message="invalid worker key")
        status, headers, body = self.request("HEAD", "/health", headers={"X-Worker-Key": None})
        self.assertEqual((status, body, headers["content-type"]), (401, b"", "application/json; charset=utf-8"))
        self.error("GET", "/api/content/catalog", status=401)

    def test_unsupported_http_methods_return_json_405(self) -> None:
        for method in ("PUT", "PATCH", "DELETE"):
            with self.subTest(method=method):
                self.error(method, "/api/sets", {}, status=405, message="请求方法不允许")


if __name__ == "__main__":
    unittest.main()
