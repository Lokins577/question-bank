from __future__ import annotations

from contextlib import closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest


DEPLOY = Path(__file__).resolve().parent
ROOT = DEPLOY.parents[1]


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class DeployTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="bioquest-deploy-")
        self.addCleanup(self.temporary.cleanup)
        self.data = Path(self.temporary.name) / "data"
        self.key = secrets.token_hex(32)
        self.env = {name: value for name, value in os.environ.items() if not name.startswith("BQ_")}
        self.env.update({
            "BQ_DATA_DIR": str(self.data),
            "BQ_BIND": "127.0.0.1",
            "BQ_PORT": str(free_port()),
            "BQ_WORKER_KEY": self.key,
            "PYTHONDONTWRITEBYTECODE": "1",
        })

    def test_invalid_configuration_does_not_create_database(self) -> None:
        for changes in [
            {"BQ_WORKER_KEY": ""},
            {"BQ_WORKER_KEY": "dev-worker-key"},
            {"BQ_WORKER_KEY": "replace" + "0" * 40},
            {"BQ_TEACHER_CODE": "20261202"},
            {"BQ_BIND": "0.0.0.0"},
            {"BQ_DATA_DIR": "relative/data"},
            {"BQ_PORT": "0"},
            {"BQ_PORT": "invalid"},
        ]:
            with self.subTest(changes=changes):
                result = subprocess.run(
                    ["bash", str(DEPLOY / "run.sh")], cwd="/", env=self.env | changes,
                    capture_output=True, text=True, timeout=5,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(self.key, result.stdout + result.stderr)
                self.assertFalse(self.data.exists())

    def start_server(self, cwd: str, defaults: bool = False) -> subprocess.Popen:
        env = self.env.copy()
        script = DEPLOY / "run.sh"
        if defaults:
            sandbox = Path(self.temporary.name) / "project"
            destination = sandbox / "server" / "deploy"
            destination.mkdir(parents=True)
            for name in ("run.sh", "serve.py"):
                (destination / name).write_bytes((DEPLOY / name).read_bytes())
            for source in (ROOT / "server").glob("*.py"):
                (sandbox / "server" / source.name).write_bytes(source.read_bytes())
            self.data = sandbox / "server" / "data"
            env.pop("BQ_DATA_DIR")
            script = destination / "run.sh"
        process = subprocess.Popen(
            ["bash", str(script)], cwd=cwd, env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )

        def stop() -> None:
            process.terminate()
            try:
                process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate(timeout=5)

        self.addCleanup(stop)
        for _ in range(100):
            if process.poll() is not None:
                self.fail(f"服务启动失败：{process.stderr.read().decode()}")
            try:
                connection = http.client.HTTPConnection("127.0.0.1", int(env["BQ_PORT"]), timeout=0.1)
                connection.connect()
                connection.close()
                return process
            except OSError:
                time.sleep(0.03)
        self.fail("服务启动超时")

    def request(
        self, method: str, path: str, key: str | None, *, headers=None, payload=None, extra_headers=(),
    ) -> tuple[int, dict, bytes]:
        connection = http.client.HTTPConnection("127.0.0.1", int(self.env["BQ_PORT"]), timeout=3)
        try:
            outgoing = {} if key is None else {"X-Worker-Key": key}
            outgoing.update(headers or {})
            body = None if payload is None else json.dumps(payload).encode("utf-8")
            if body is not None:
                outgoing["Content-Type"] = "application/json"
                outgoing["Content-Length"] = str(len(body))
            connection.putrequest(method, path)
            for name, value in (*outgoing.items(), *extra_headers):
                connection.putheader(name, value)
            connection.endheaders(body)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def test_foreign_cwd_and_all_routes_require_key(self) -> None:
        self.start_server("/")
        self.assertTrue((self.data / "bq.sqlite3").is_file())
        for method, path in [
            ("GET", "/health"), ("GET", "/api/sets"), ("GET", "/assets/missing.png"),
            ("POST", "/api/check"), ("POST", "/api/submit"), ("OPTIONS", "/api/sets"),
            ("HEAD", "/health"),
        ]:
            for key in (None, "wrong"):
                with self.subTest(method=method, path=path, key=key):
                    self.assertEqual(self.request(method, path, key)[0], 401)
        status, headers, body = self.request("GET", "/health", self.key)
        self.assertEqual(status, 200)
        self.assertNotEqual(headers.get("Access-Control-Allow-Origin"), "*")
        self.assertIn(b'"ok": true', body)
        self.assertEqual(self.request("GET", "/api/sets", self.key)[0], 200)
        connection = http.client.HTTPConnection("127.0.0.1", int(self.env["BQ_PORT"]), timeout=3)
        try:
            connection.putrequest("GET", "/health")
            connection.putheader("X-Worker-Key", self.key)
            connection.putheader("X-Worker-Key", self.key)
            connection.endheaders()
            self.assertEqual(connection.getresponse().status, 401)
        finally:
            connection.close()

    def test_default_data_path_from_foreign_cwd(self) -> None:
        self.start_server("/tmp", defaults=True)
        self.assertTrue((self.data / "bq.sqlite3").is_file())
        self.assertFalse((self.data.parent / "server" / "data").exists())

    def test_obsolete_content_key_does_not_block_startup(self) -> None:
        self.env["BQ_CONTENT_KEY"] = "dev-content-key"
        self.start_server("/")
        self.assertEqual(self.request("GET", "/health", self.key)[0], 200)
        self.assertEqual(self.request("GET", "/api/content/catalog", self.key, headers={
            "X-Content-Key": self.env["BQ_CONTENT_KEY"],
        })[0], 401)

    def test_deploy_entry_clears_both_cors_environment_names(self) -> None:
        origin = "https://untrusted.example.com"
        self.env.update({"BQ_CORS_ORIGIN": origin, "BQ_CORS_ORIGINS": origin})
        self.start_server("/")
        status, headers, _ = self.request("GET", "/health", self.key, headers={"Origin": origin})
        self.assertEqual(status, 403)
        self.assertNotIn("Access-Control-Allow-Origin", headers)

    def test_login_limits_use_only_authenticated_worker_client_ip(self) -> None:
        self.start_server("/")
        for number, (headers, address) in enumerate([
            ({"X-Worker-Client-IP": "192.0.2.1", "X-Forwarded-For": "198.51.100.1, 198.51.100.2"}, "192.0.2.1"),
            ({"X-Worker-Client-IP": "192.0.2.2", "CF-Connecting-IP": "198.51.100.3"}, "192.0.2.2"),
            ({"X-Worker-Client-IP": "2001:0DB8:0:0::1"}, "2001:db8::1"),
            ({"X-Worker-Client-IP": "2001:db8::1"}, "2001:db8::1"),
            ({"X-Forwarded-For": "198.51.100.4", "X-Real-IP": "198.51.100.5", "CF-Connecting-IP": "198.51.100.6"}, "127.0.0.1"),
        ]):
            with self.subTest(address=address):
                self.assertEqual(self.request("POST", "/api/auth/login", self.key, headers=headers, payload={
                    "studentNo": f"missing-{number}", "password": "wrong-password",
                })[0], 400)
        with closing(sqlite3.connect(self.data / "bq.sqlite3")) as connection:
            actual = dict(connection.execute("SELECT key, attempts FROM login_limits WHERE key LIKE 'ip:%'"))
        expected = {
            "ip:" + hashlib.sha256(address.encode()).hexdigest(): attempts
            for address, attempts in [("192.0.2.1", 1), ("192.0.2.2", 1), ("2001:db8::1", 2), ("127.0.0.1", 1)]
        }
        self.assertEqual(actual, expected)

    def test_invalid_or_duplicate_worker_client_ip_is_rejected_after_key(self) -> None:
        self.start_server("/")
        for address in ("", "not-an-ip", "192.0.2.1, 198.51.100.1", "127.1", "192.0.2.1:8080", "[2001:db8::1]", "fe80::1%eth0"):
            for key, expected in ((None, 401), ("wrong", 401), (self.key, 400)):
                with self.subTest(address=address, authenticated=key == self.key):
                    self.assertEqual(self.request("GET", "/health", key, headers={"X-Worker-Client-IP": address})[0], expected)
        self.assertEqual(self.request(
            "GET", "/health", self.key, headers={"X-Worker-Client-IP": "192.0.2.1"},
            extra_headers=(("X-Worker-Client-IP", "192.0.2.1"),),
        )[0], 400)
        self.assertEqual(self.request("GET", "/health", self.key)[0], 200)
        with closing(sqlite3.connect(self.data / "bq.sqlite3")) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM login_limits").fetchone()[0], 0)

    def test_nginx_passes_only_dedicated_worker_client_ip(self) -> None:
        configuration = (DEPLOY / "nginx.conf").read_text(encoding="utf-8")
        self.assertIn("include /etc/nginx/cloudflare-ips.conf;", configuration)
        self.assertIn("proxy_set_header X-Worker-Key $http_x_worker_key;", configuration)
        self.assertIn("proxy_set_header X-Worker-Client-IP $http_x_worker_client_ip;", configuration)
        for name in ("X-Forwarded-For", "X-Real-IP", "CF-Connecting-IP", "Forwarded"):
            self.assertIn(f'proxy_set_header {name} "";', configuration)
        self.assertNotIn("$proxy_add_x_forwarded_for", configuration)

    def test_environment_templates_exclude_obsolete_content_key(self) -> None:
        for name in (".env.example", ".env.test.example"):
            with self.subTest(template=name):
                values = dict(line.split("=", 1) for line in (DEPLOY / name).read_text(encoding="utf-8").splitlines())
                self.assertNotIn("BQ_CONTENT_KEY", values)
                self.assertEqual(values["BQ_WORKER_KEY"], "")
                self.assertEqual(values["BQ_REQUIRE_WORKER_KEY"], "1")
                self.assertEqual(values["BQ_CORS_ORIGIN"], "")
                self.assertEqual(values["BQ_CORS_ORIGINS"], "")
                self.assertTrue(Path(values["BQ_DATA_DIR"]).is_absolute())


if __name__ == "__main__":
    unittest.main()
