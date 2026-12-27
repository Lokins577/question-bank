from __future__ import annotations

import base64
import binascii
import hmac
import ipaddress
import json
import logging
import os
import re
import socket
import sqlite3
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from auth import AuthService
from catalog import CatalogStore
from cloze import ClozeService
from docx_parser import MAX_DOCX_BYTES, assign_levels, parse_docx
from practice import PracticeService


DATA_DIR = os.environ.get("BQ_DATA_DIR", str(Path(__file__).parent / "data"))
MAX_BODY = int(os.environ.get("BQ_MAX_BODY", 32 * 1024 * 1024))
WORKER_KEY = os.environ.get("BQ_WORKER_KEY", "")
REQUIRE_WORKER_KEY = os.environ.get("BQ_REQUIRE_WORKER_KEY") == "1"
ORIGINS = set(filter(None, re.split(r"[\s,]+", os.environ.get("BQ_CORS_ORIGINS", os.environ.get("BQ_CORS_ORIGIN", "")))))
IMPORT_LOCK = threading.BoundedSemaphore(1)
AUTH_LOCK = threading.BoundedSemaphore(2)
STORE = CatalogStore(DATA_DIR)
CLOZE = ClozeService(STORE)
AUTH = AuthService(STORE)
PRACTICE = PracticeService(STORE)


class HTTPError(Exception):
    def __init__(self, status: int, message: str):
        self.status = status
        self.message = message


class Handler(BaseHTTPRequestHandler):
    server_version = "BioQuest/0.2"
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def log_message(self, fmt: str, *args: Any) -> None:
        logging.info("http status=%s", str(args[1]) if len(args) > 1 else "-")

    def _cors(self):
        origin = self.headers.get("Origin", "")
        if origin and origin in ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
        self.send_header("Vary", "Origin")

    def _send(self, status: int, payload: Any, public: int = 0):
        body = b"" if status == 204 else json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", f"public, max-age={public}" if public else "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._cors()
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)

    def _token(self) -> str:
        values = self.headers.get_all("Authorization", [])
        if len(values) != 1 or not values[0].startswith("Bearer "):
            return ""
        return values[0][7:]

    def _user(self, roles=None, optional=False):
        token = self._token()
        user = AUTH.authenticate(token) if token else None
        if not user and not optional:
            raise HTTPError(401, "请先登录或重新登录")
        if user and roles and user["role"] not in roles:
            raise HTTPError(403, "此账号没有操作权限")
        return user

    def _payload(self):
        if self.headers.get("Transfer-Encoding"):
            raise HTTPError(400, "不支持分块请求体")
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not lengths[0].isdigit():
            raise HTTPError(400, "请求长度无效")
        length = int(lengths[0])
        if length > MAX_BODY:
            raise HTTPError(413, "请求内容超过限制")
        if self.headers.get_content_type() != "application/json":
            raise HTTPError(415, "请求必须为 JSON")
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise HTTPError(400, "请求内容不完整")
        try:
            def reject(value):
                raise ValueError("无效数值")
            payload = json.loads(raw.decode("utf-8"), parse_constant=reject)
        except (ValueError, UnicodeError, RecursionError):
            raise HTTPError(400, "无效 JSON") from None
        if not isinstance(payload, dict):
            raise HTTPError(400, "请求必须是 JSON 对象")
        return payload

    def _blob(self, payload, limit):
        content = payload.get("contentBase64")
        if not isinstance(content, str) or not content or len(content) > ((limit + 2) // 3) * 4:
            raise HTTPError(413, "文件为空或超过限制")
        try:
            blob = base64.b64decode(content, validate=True)
        except (ValueError, binascii.Error):
            raise HTTPError(400, "文件编码无效") from None
        if not 0 < len(blob) <= limit:
            raise HTTPError(413, "文件为空或超过限制")
        return blob

    def _asset(self, path):
        relative = urllib.parse.unquote(path[len("/assets/"):])
        if not re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+\.(?:png|jpe?g|gif|webp)", relative, re.I):
            raise HTTPError(404, "图片不存在")
        root = (STORE.data_dir / "assets").resolve()
        target = (root / relative).resolve()
        if root not in target.parents or not target.is_file():
            raise HTTPError(404, "图片不存在")
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}[target.suffix.lower()])
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "public, max-age=86400")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._cors()
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _run(self):
        try:
            if REQUIRE_WORKER_KEY:
                keys = self.headers.get_all("X-Worker-Key", [])
                if not WORKER_KEY or len(keys) != 1 or not hmac.compare_digest(keys[0].encode(), WORKER_KEY.encode()):
                    raise HTTPError(401, "invalid worker key")
            origin = self.headers.get("Origin", "")
            if origin and origin not in ORIGINS:
                raise HTTPError(403, "来源不允许")
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            query = urllib.parse.parse_qs(parsed.query)
            param = lambda key: query.get(key, [""])[0]
            if self.command == "OPTIONS":
                return self._send(204, {})
            if self.command in ("GET", "HEAD"):
                return self._get(path, param)
            if self.command == "POST":
                return self._post(path)
            raise HTTPError(405, "请求方法不允许")
        except HTTPError as error:
            self.close_connection = True
            self._send(error.status, {"error": error.message})
        except ValueError as error:
            self.close_connection = True
            status = 429 if "频繁" in str(error) else 409 if "revision" in str(error) else 400
            self._send(status, {"error": str(error)})
        except sqlite3.OperationalError:
            self.close_connection = True
            self._send(503, {"error": "数据服务繁忙，请稍后重试"})
        except (BrokenPipeError, ConnectionResetError, socket.timeout):
            self.close_connection = True
        except Exception:
            self.close_connection = True
            logging.exception("request_failed")
            self._send(500, {"error": "服务暂不可用"})

    def do_GET(self):
        self._run()

    def do_HEAD(self):
        self._run()

    def do_POST(self):
        self._run()

    def do_OPTIONS(self):
        self._run()

    def do_PUT(self):
        self._run()

    def do_PATCH(self):
        self._run()

    def do_DELETE(self):
        self._run()

    def do_TRACE(self):
        self._run()

    def _get(self, path, param):
        if path == "/health":
            with STORE._conn() as conn:
                conn.execute("SELECT 1").fetchone()
            return self._send(200, {"ok": True, "service": "vps", "version": "0.2"})
        if path.startswith("/assets/"):
            return self._asset(path)
        if path == "/api/sets":
            return self._send(200, {"sets": STORE.list_sets()}, public=30)
        if path == "/api/banks":
            return self._send(200, {"banks": STORE.list_banks()}, public=30)
        if path.startswith("/api/sets/") and path.endswith("/play"):
            result = STORE.play_set(urllib.parse.unquote(path[10:-5]))
            if result is None:
                raise HTTPError(404, "题集不存在")
            return self._send(200, result, public=30)
        if path == "/api/board":
            return self._send(200, PRACTICE.board(param("scope") or "week", param("set"), self._user(optional=True)))
        if path == "/api/auth/me":
            return self._send(200, {"user": self._user()})
        if path == "/api/cloze" or path.startswith("/api/cloze/"):
            self._user()
            result = CLOZE.lessons() if path == "/api/cloze" else CLOZE.pack(path[11:])
            if result is None:
                raise HTTPError(404, "章节不存在或已下架")
            return self._send(200, result)
        if path == "/api/teacher/cloze":
            self._user({"teacher", "admin"})
            return self._send(200, CLOZE.attempts(param("className")))
        if path == "/api/content/cloze":
            self._user({"editor", "admin"})
            return self._send(200, CLOZE.catalog())
        if path == "/api/me/progress":
            return self._send(200, PRACTICE.progress(self._user(), param("set")))
        if path.startswith("/api/teacher/"):
            self._user({"teacher", "admin"})
            if path == "/api/teacher/sets":
                with STORE._conn() as conn:
                    rows = conn.execute(
                        "SELECT id, title, published FROM sets UNION ALL "
                        "SELECT set_id AS id, MAX(set_title) AS title, 0 AS published FROM practice_sessions "
                        "WHERE set_id NOT IN (SELECT id FROM sets) GROUP BY set_id ORDER BY id"
                    ).fetchall()
                return self._send(200, {"sets": [{"id": row["id"], "title": row["title"], "published": bool(row["published"])} for row in rows]})
            if path == "/api/teacher/students":
                return self._send(200, {"students": AUTH.students()})
            if path == "/api/teacher/stats":
                return self._send(200, PRACTICE.stats(param("set"), param("className")))
            if path == "/api/teacher/attempts":
                return self._send(200, PRACTICE.attempts(param("set"), param("className")))
        if path.startswith("/api/content/"):
            self._user({"editor", "admin"})
            if path == "/api/content/catalog":
                return self._send(200, STORE.catalog())
            if path == "/api/content/questions":
                return self._send(200, {"questions": STORE.list_questions(param("bank"), param("q"))})
            if path.startswith("/api/content/sets/"):
                result = STORE.get_set(urllib.parse.unquote(path[18:]), include_unpublished=True)
                if result is None:
                    raise HTTPError(404, "题集不存在")
                return self._send(200, result)
        raise HTTPError(404, "接口不存在")

    def _post(self, path):
        if path == "/api/auth/login":
            payload = self._payload()
            if not AUTH_LOCK.acquire(blocking=False):
                raise HTTPError(429, "登录服务繁忙，请稍后重试")
            try:
                ip = self.client_address[0]
                if REQUIRE_WORKER_KEY:
                    addresses = self.headers.get_all("X-Worker-Client-IP", [])
                    if len(addresses) > 1:
                        raise HTTPError(400, "客户端地址无效")
                    if addresses:
                        try:
                            if "%" in addresses[0]:
                                raise ValueError()
                            ip = str(ipaddress.ip_address(addresses[0]))
                        except ValueError:
                            raise HTTPError(400, "客户端地址无效") from None
                return self._send(200, AUTH.login(payload, ip))
            finally:
                AUTH_LOCK.release()
        if path.startswith("/api/auth/"):
            user = self._user()
            payload = self._payload()
            if path == "/api/auth/logout":
                AUTH.logout(self._token())
                return self._send(200, {"ok": True})
            if path == "/api/auth/profile":
                return self._send(200, {"user": AUTH.profile(user, payload)})
            if path == "/api/auth/password":
                AUTH.password(user, payload, self._token())
                return self._send(200, {"ok": True})
        if path == "/api/cloze/submit":
            return self._send(200, CLOZE.submit(self._user(), self._payload()))
        if path == "/api/content/cloze":
            self._user({"editor", "admin"})
            return self._send(200, CLOZE.save(self._payload()))
        if path in ("/api/practice/start", "/api/check", "/api/submit"):
            user = self._user()
            payload = self._payload()
            operation = {"/api/practice/start": PRACTICE.start, "/api/check": PRACTICE.check, "/api/submit": PRACTICE.submit}[path]
            return self._send(200, operation(user, payload))
        if path.startswith("/api/teacher/"):
            self._user({"teacher", "admin"})
            payload = self._payload()
            if path == "/api/teacher/students":
                return self._send(200, AUTH.create_students(payload))
            if path == "/api/teacher/students/reset-password":
                AUTH.reset_student(payload)
                return self._send(200, {"ok": True})
        if path.startswith("/api/content/"):
            self._user({"editor", "admin"})
            payload = self._payload()
            kinds = {"/api/content/banks": "bank", "/api/content/libraries": "library", "/api/content/point-sets": "pointSet", "/api/content/points": "point"}
            if path in kinds:
                return self._send(200, STORE.save_entity(kinds[path], payload))
            if path == "/api/content/delete":
                result = STORE.delete_entity(payload.get("kind"), payload.get("id"))
                if result is None:
                    raise HTTPError(404, "内容不存在")
                return self._send(200, result)
            if path == "/api/content/questions":
                return self._send(200, STORE.save_question(payload))
            if path == "/api/content/publish":
                return self._send(200, STORE.publish_set(payload))
            if path == "/api/content/unpublish":
                result = STORE.unpublish(payload.get("id"))
                if result is None:
                    raise HTTPError(404, "题集不存在")
                return self._send(200, result)
            if path in ("/api/content/import-docx", "/api/content/upload-image"):
                if not IMPORT_LOCK.acquire(blocking=False):
                    raise HTTPError(429, "已有文件正在处理，请稍后重试")
                try:
                    if path.endswith("upload-image"):
                        image = STORE.save_asset("uploads", payload.get("fileName"), self._blob(payload, 8 * 1024 * 1024))
                        return self._send(200, {"image": image})
                    set_id = payload.get("setId")
                    if not isinstance(set_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", set_id):
                        raise HTTPError(400, "题集 ID 格式无效")
                    parsed = parse_docx(self._blob(payload, MAX_DOCX_BYTES), set_id)
                    assign_levels(parsed["questions"])
                    for question in parsed["questions"]:
                        if len(question["id"]) > 128:
                            import hashlib
                            suffix = str(question["number"])
                            prefix = hashlib.sha256(set_id.encode()).hexdigest()[:16]
                            question["id"] = f"import-{prefix}-q{suffix}"
                        filename = question.pop("_imageFile", "")
                        if filename and parsed["media"].get(filename):
                            question["image"] = STORE.save_asset(set_id, filename, parsed["media"][filename])
                    return self._send(200, {"setId": set_id, "questions": parsed["questions"], "warnings": parsed["warnings"]})
                finally:
                    IMPORT_LOCK.release()
        raise HTTPError(404, "接口不存在")


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128

    def __init__(self, address, handler):
        self.slots = threading.BoundedSemaphore(32)
        super().__init__(address, handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            try:
                request.sendall(b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    bind = os.environ.get("BQ_BIND", "127.0.0.1")
    port = int(os.environ.get("BQ_PORT", "8787"))
    httpd = Server((bind, port), Handler)
    print(f"BioQuest API on http://{bind}:{port}", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
