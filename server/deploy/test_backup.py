from __future__ import annotations

from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from backup import restore, snapshot, verify

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from server.auth import AuthService
from server.catalog import CatalogStore


class BackupTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="bioquest-backup-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.data = self.root / "data"
        self.data.mkdir()
        (self.data / "assets").mkdir()
        (self.data / "assets" / "image.png").write_bytes(b"image-data")
        (self.data / "questions").mkdir()
        (self.data / "questions" / "q1.json").write_text('{"id":"q1"}', encoding="utf-8")
        self.connection = sqlite3.connect(self.data / "bq.sqlite3")
        self.addCleanup(self.connection.close)
        self.connection.execute("PRAGMA journal_mode=WAL")
        self.connection.execute("CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT)")
        self.connection.execute("INSERT INTO records(value) VALUES ('committed-in-wal')")
        self.connection.commit()
        self.backup = self.root / "backup"

    def test_roundtrip_includes_committed_wal_and_assets(self) -> None:
        self.assertTrue((self.data / "bq.sqlite3-wal").exists())
        snapshot(self.data, self.backup)
        verify(self.backup)
        self.assertFalse((self.backup / "bq.sqlite3-wal").exists())
        self.assertFalse((self.backup / "bq.sqlite3-shm").exists())
        destination = self.root / "restored"
        restore(self.backup, destination)
        connection = sqlite3.connect(destination / "bq.sqlite3")
        try:
            self.assertEqual(connection.execute("SELECT value FROM records").fetchone()[0], "committed-in-wal")
        finally:
            connection.close()
        self.assertEqual((destination / "assets" / "image.png").read_bytes(), b"image-data")
        self.assertEqual((destination / "questions" / "q1.json").read_bytes(), (self.data / "questions" / "q1.json").read_bytes())

    def test_restore_revokes_only_login_sessions_and_keeps_backup_unchanged(self) -> None:
        with self.connection:
            self.connection.execute("CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, expires_at REAL)")
            self.connection.executemany("INSERT INTO sessions VALUES (?, ?)", [("active-token", 4_000_000_000), ("expired-token", 0)])
            for table in ("users", "practice_sessions", "practice_questions", "attempts", "login_limits"):
                self.connection.execute(f"CREATE TABLE {table} (id TEXT PRIMARY KEY, value TEXT)")
                self.connection.execute(f"INSERT INTO {table} VALUES ('retained', 'unchanged')")
        snapshot(self.data, self.backup)
        original = {path.name: path.read_bytes() for path in (self.backup / "bq.sqlite3", self.backup / "manifest.json")}
        for name in ("restored", "restored-again"):
            with self.subTest(destination=name):
                destination = self.root / name
                restore(self.backup, destination)
                with closing(sqlite3.connect(destination / "bq.sqlite3")) as connection:
                    self.assertEqual(connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0)
                    self.assertEqual(connection.execute("SELECT value FROM records").fetchone()[0], "committed-in-wal")
                    for table in ("users", "practice_sessions", "practice_questions", "attempts", "login_limits"):
                        self.assertEqual(connection.execute(f"SELECT * FROM {table}").fetchall(), [("retained", "unchanged")])
                self.assertFalse((destination / "bq.sqlite3-wal").exists())
                self.assertFalse((destination / "bq.sqlite3-shm").exists())
        self.assertEqual(self.connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 2)
        for name, content in original.items():
            self.assertEqual((self.backup / name).read_bytes(), content)
        verify(self.backup)

    def test_restored_accounts_require_fresh_login(self) -> None:
        auth = AuthService(CatalogStore(self.data))
        credentials = {"studentNo": "backup-student", "password": "Backup-test-password-1", "name": "恢复测试"}
        user = auth.create_user(credentials, "student")
        token = auth.login(credentials, "192.0.2.1")["token"]
        self.assertEqual(auth.authenticate(token), user)
        snapshot(self.data, self.backup)
        destination = self.root / "restored-auth"
        restore(self.backup, destination)
        restored = AuthService(CatalogStore(destination))
        self.assertIsNone(restored.authenticate(token))
        fresh = restored.login(credentials, "192.0.2.1")
        self.assertEqual(fresh["user"], user)
        self.assertEqual(restored.authenticate(fresh["token"]), user)
        self.assertEqual(auth.authenticate(token), user)
        verify(self.backup)

    def test_tampered_backup_cannot_restore(self) -> None:
        snapshot(self.data, self.backup)
        (self.backup / "assets" / "image.png").write_bytes(b"tampered")
        destination = self.root / "restored"
        with self.assertRaises(ValueError):
            restore(self.backup, destination)
        self.assertFalse(destination.exists())

    def test_never_overwrite_existing_or_nested_destination(self) -> None:
        for destination in (self.data, self.data / "backup", self.root):
            with self.subTest(destination=destination), self.assertRaises(ValueError):
                snapshot(self.data, destination)
        snapshot(self.data, self.backup)
        with self.assertRaises(FileExistsError):
            snapshot(self.data, self.backup)
        with self.assertRaises(FileExistsError):
            restore(self.backup, self.data)

    def test_symlinks_are_rejected(self) -> None:
        (self.data / "assets" / "link").symlink_to(self.data / "questions")
        with self.assertRaises(ValueError):
            snapshot(self.data, self.backup)

    def test_cli_requires_explicit_offline_confirmation(self) -> None:
        result = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("backup.py")), "snapshot", str(self.data), str(self.backup)],
            capture_output=True, text=True, timeout=5,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.backup.exists())

    def test_cli_roundtrip(self) -> None:
        with self.connection:
            self.connection.execute("CREATE TABLE sessions (token_hash TEXT PRIMARY KEY)")
            self.connection.execute("INSERT INTO sessions VALUES ('old-token')")
        script = str(Path(__file__).with_name("backup.py"))
        destination = self.root / "restored-cli"
        for arguments in (
            ["snapshot", str(self.data), str(self.backup), "--offline"],
            ["verify", str(self.backup)],
            ["restore", str(self.backup), str(destination), "--offline"],
        ):
            with self.subTest(arguments=arguments):
                result = subprocess.run([sys.executable, script, *arguments], capture_output=True, text=True, timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.backup.stat().st_mode & 0o777, 0o700)
        self.assertEqual((destination / "assets" / "image.png").read_bytes(), b"image-data")
        with closing(sqlite3.connect(destination / "bq.sqlite3")) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main()
