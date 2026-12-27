from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from copy import deepcopy
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from server.auth import STUDENT_BATCH_LIMIT, AuthService
from server.catalog import CatalogStore
from server.practice import PracticeService
from server.store import Store


class TemporaryDataTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="bioquest-services-")
        self.addCleanup(self.temporary.cleanup)
        self.data = Path(self.temporary.name) / "data"

    def set_payload(self, set_id: str = "services-set") -> dict:
        return {
            "id": set_id, "weekKey": set_id, "title": "服务测试题集", "subtitle": "临时数据",
            "bankId": "bank_bio", "libraryId": "lib_weekly", "durationSec": 600, "published": True,
            "questions": [
                {
                    "id": f"{set_id}-q{number}", "bankId": "bank_bio", "number": number,
                    "type": "single_choice", "stem": f"第 {number} 题的题干",
                    "options": {letter: f"第 {number} 题选项 {letter}" for letter in "ABCD"},
                    "answer": answer, "explanation": f"第 {number} 题的原始解析",
                    "difficulty": 0.85, "source": "服务测试", "knowledge": knowledge,
                    "knowledgeIds": [], "image": "", "level": "L1" if number <= 2 else "L2",
                    "score": number * 10,
                }
                for number, (answer, knowledge) in enumerate(
                    (("A", ["细胞"]), ("B", ["细胞", "遗传"]), ("C", ["遗传"]), ("D", ["生态"])), 1,
                )
            ],
        }

    def rows(self, sql: str, parameters: tuple = ()) -> list[dict]:
        with closing(sqlite3.connect(self.data / "bq.sqlite3")) as conn:
            conn.row_factory = sqlite3.Row
            return [dict(row) for row in conn.execute(sql, parameters).fetchall()]


class CatalogTestCase(TemporaryDataTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.store = CatalogStore(self.data)


class AuthTestCase(CatalogTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.auth = AuthService(self.store)

    def create_user(self, student_no: str = "20260001", role: str = "student", class_name: str = "一班") -> dict:
        return self.auth.create_user({
            "studentNo": student_no, "password": "Original-password-1",
            "name": f"测试{role}-{student_no[-2:]}", "className": class_name,
        }, role)

    def login(self, user: dict, password: str = "Original-password-1") -> dict:
        return self.auth.login({"studentNo": user["studentNo"], "password": password}, "127.0.0.1")


class MigrationTests(TemporaryDataTestCase):
    def test_fresh_migrations_are_repeatable_and_configure_sqlite(self) -> None:
        for _ in range(2):
            store = CatalogStore(self.data)
            AuthService(store)
            PracticeService(store)
            with store._conn() as conn:
                self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "wal")
                self.assertGreaterEqual(conn.execute("PRAGMA busy_timeout").fetchone()[0], 15000)
                self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
                tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                self.assertTrue({
                    "banks", "libraries", "sets", "set_questions", "questions", "attempts",
                    "point_sets", "points", "question_points", "users", "sessions",
                    "login_limits", "practice_sessions", "practice_questions",
                }.issubset(tables))
                self.assertTrue({"number", "level", "score"}.issubset(
                    {row[1] for row in conn.execute("PRAGMA table_info(set_questions)")}
                ))
                self.assertTrue({"knowledge_json", "default_score"}.issubset(
                    {row[1] for row in conn.execute("PRAGMA table_info(questions)")}
                ))
            self.assertEqual(store.list_sets(), [])
            self.assertEqual(len(store.list_banks()), 1)

    def test_legacy_migration_preserves_data_without_claiming_device_attempts(self) -> None:
        legacy = Store(self.data)
        payload = self.set_payload()
        legacy.publish_set(payload)
        legacy.save_attempt(
            payload["id"], {"deviceId": "20260001", "name": "旧设备用户", "className": "一班"},
            {"score": 26, "correct": 2, "total": 4, "durationSec": 25},
        )
        original_set = legacy.get_set(payload["id"])
        tables = ("banks", "libraries", "sets", "set_questions", "questions", "attempts")
        original_rows = {table: self.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables}
        original_files = {path.relative_to(self.data): path.read_bytes() for path in (self.data / "questions").rglob("*.json")}
        asset = self.data / "assets" / "legacy.png"
        asset.write_bytes(b"legacy-asset-preserved")
        for _ in range(2):
            store = CatalogStore(self.data)
            auth = AuthService(store)
            practice = PracticeService(store)
            for table, expected in original_rows.items():
                self.assertEqual(self.rows(f"SELECT {', '.join(expected[0])} FROM {table} ORDER BY rowid"), expected)
            migrated = store.get_set(payload["id"])
            for key, value in original_set.items():
                if key != "questions":
                    self.assertEqual(migrated[key], value)
            for old, new in zip(original_set["questions"], migrated["questions"]):
                for key, value in old.items():
                    self.assertEqual(new[key], value)
            self.assertEqual(len(migrated["questions"]), 4)
            self.assertTrue(migrated["revision"])
            self.assertEqual(asset.read_bytes(), b"legacy-asset-preserved")
            self.assertEqual(
                {path.relative_to(self.data): path.read_bytes() for path in (self.data / "questions").rglob("*.json")}, original_files,
            )
        user = auth.create_user({"studentNo": "20260001", "password": "Temporary-password-1", "name": "新学生"}, "student")
        self.assertEqual(practice.progress(user, payload["id"]), {"attempts": {}, "best": 0, "history": []})
        self.assertEqual(practice.attempts()["attempts"], [])
        self.assertEqual(practice.board("week", payload["id"], user)["rows"], [])
        self.assertEqual(practice.board("total", "", user)["rows"], [])
        self.assertEqual(practice.stats(payload["id"])["attempts"], 0)
        self.assertEqual(self.rows("SELECT * FROM attempts"), original_rows["attempts"])


class CatalogTests(CatalogTestCase):
    def test_revision_tracks_content_not_timestamps_or_identical_publish(self) -> None:
        payload = self.set_payload()
        original = self.store.publish_set(payload)
        with self.store._conn() as conn:
            conn.execute("UPDATE sets SET created_at='2001-01-01T00:00:00+00:00'")
            conn.execute("UPDATE questions SET created_at='2002-01-01T00:00:00+00:00'")
        self.assertEqual(self.store.get_set(payload["id"])["revision"], original["revision"])
        self.assertEqual(self.store.publish_set(self.store.get_set(payload["id"]))["revision"], original["revision"])
        question = self.store.list_questions(query=payload["questions"][0]["id"])[0]
        question.update(stem="修改后的题干", answer="D")
        updated = self.store.save_question(question)
        self.assertNotEqual(updated["revision"], question["revision"])
        changed = self.store.get_set(payload["id"])
        self.assertNotEqual(changed["revision"], original["revision"])
        self.assertEqual(CatalogStore(self.data).get_set(payload["id"]), changed)

    def test_reused_questions_keep_set_local_number_level_and_score(self) -> None:
        payload = self.set_payload()
        self.store.publish_set(payload)
        original = self.store.get_set(payload["id"])
        reused = deepcopy(original)
        reused.pop("revision")
        reused.update(id="reused-set", weekKey="reused-set", title="复用题集")
        for number, question in enumerate(reused["questions"], 101):
            question.update(number=number, level="重排关卡", score=7)
        self.store.publish_set(reused)
        self.assertEqual(self.store.get_set(payload["id"]), original)
        current = CatalogStore(self.data).get_set(reused["id"])
        self.assertEqual(
            [(question["number"], question["level"], question["score"]) for question in current["questions"]],
            [(number, "重排关卡", 7) for number in range(101, 105)],
        )
        self.assertEqual(current["totalScore"], 28)
        self.assertEqual(
            [question["revision"] for question in current["questions"]],
            [question["revision"] for question in original["questions"]],
        )
        self.assertEqual(self.rows("SELECT COUNT(*) AS count FROM questions")[0]["count"], 4)
        self.assertEqual(self.rows("SELECT COUNT(*) AS count FROM set_questions")[0]["count"], 8)

    def test_public_play_omits_answers_without_mutating_full_content(self) -> None:
        payload = self.set_payload()
        self.store.publish_set(payload)
        original = self.store.get_set(payload["id"])
        public = self.store.play_set(payload["id"])
        self.assertEqual(public["revision"], original["revision"])
        self.assertEqual(len(public["questions"]), 4)
        for full, question in zip(original["questions"], public["questions"]):
            self.assertEqual(question, {key: value for key, value in full.items() if key not in ("answer", "explanation")})
        self.assertEqual(self.store.get_set(payload["id"]), original)

    def test_drafts_and_unpublished_sets_are_not_public(self) -> None:
        payload = self.set_payload()
        payload["published"] = False
        self.store.publish_set(payload)
        self.assertIsNone(self.store.get_set(payload["id"]))
        self.assertIsNone(self.store.play_set(payload["id"]))
        self.assertEqual(self.store.list_sets(), [])
        self.assertEqual(self.store.list_banks()[0]["libraries"][0]["sets"], [])
        self.assertEqual(len(self.store.list_sets(include_unpublished=True)), 1)
        self.assertFalse(self.store.get_set(payload["id"], include_unpublished=True)["published"])
        self.assertEqual(len(self.store.catalog()["sets"]), 1)
        payload = self.store.get_set(payload["id"], include_unpublished=True)
        payload["published"] = True
        self.store.publish_set(payload)
        self.assertEqual(len(self.store.list_sets()), 1)
        self.assertEqual(self.store.unpublish(payload["id"]), {"ok": True})
        self.assertIsNone(self.store.get_set(payload["id"]))
        self.assertIsNone(self.store.get_set("missing-set"))

    def test_failed_publish_preserves_existing_content_and_revision(self) -> None:
        payload = self.set_payload()
        self.store.publish_set(payload)
        original = self.store.get_set(payload["id"])
        invalid = deepcopy(original)
        invalid["questions"][0]["stem"] = "不得写入的修改"
        invalid["questions"][-1]["knowledgeIds"] = ["missing-point"]
        with self.assertRaisesRegex(ValueError, "考点不存在或不属于该题库"):
            self.store.publish_set(invalid)
        self.assertEqual(self.store.get_set(payload["id"]), original)
        self.assertEqual(self.rows("SELECT COUNT(*) AS count FROM questions")[0]["count"], 4)

    def test_question_missing_or_stale_revision_preserves_latest_content(self) -> None:
        payload = self.set_payload()
        self.store.publish_set(payload)
        original = self.store.list_questions(query=payload["questions"][0]["id"])[0]
        updated = CatalogStore(self.data).save_question({**original, "stem": "其他编辑已保存", "answer": "D"})
        self.assertNotEqual(updated["revision"], original["revision"])
        current = self.store.get_set(payload["id"])
        rows = self.rows("SELECT * FROM questions ORDER BY qid")
        exported = self.store.question_path(original["id"]).read_bytes()
        for revision in (None, original["revision"]):
            with self.subTest(revision=revision):
                rejected = {**updated, "stem": "不得覆盖的新题干", "answer": "B"}
                rejected.pop("revision")
                if revision is not None:
                    rejected["revision"] = revision
                with self.assertRaisesRegex(ValueError, f"题目 {original['id']} 的 revision 缺失或已过期"):
                    self.store.save_question(rejected)
                self.assertEqual(self.store.list_questions(query=original["id"]), [updated])
                self.assertEqual(self.store.get_set(payload["id"]), current)
                self.assertEqual(self.rows("SELECT * FROM questions ORDER BY qid"), rows)
                self.assertEqual(self.store.question_path(original["id"]).read_bytes(), exported)

    def test_set_missing_or_stale_revision_preserves_latest_content(self) -> None:
        payload = self.set_payload()
        self.store.publish_set(payload)
        original = self.store.get_set(payload["id"])
        updated = CatalogStore(self.data).publish_set({**original, "title": "其他编辑已保存的题集"})
        self.assertNotEqual(updated["revision"], original["revision"])
        tables = ("sets", "set_questions", "questions", "question_points")
        rows = {table: self.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables}
        exported = {path: path.read_bytes() for path in (self.data / "questions").rglob("*.json")}
        for revision in (None, original["revision"]):
            with self.subTest(revision=revision):
                rejected = deepcopy(updated)
                rejected.update(title="不得覆盖的题集", published=False)
                rejected["questions"][0]["stem"] = "不得覆盖的共享题"
                rejected.pop("revision")
                if revision is not None:
                    rejected["revision"] = revision
                with self.assertRaisesRegex(ValueError, f"题集 {payload['id']} 的 revision 缺失或已过期"):
                    self.store.publish_set(rejected)
                self.assertEqual(self.store.get_set(payload["id"]), updated)
                self.assertEqual({table: self.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables}, rows)
                self.assertEqual({path: path.read_bytes() for path in (self.data / "questions").rglob("*.json")}, exported)

    def test_reused_question_missing_or_stale_revision_does_not_create_set(self) -> None:
        payload = self.set_payload()
        self.store.publish_set(payload)
        original = self.store.get_set(payload["id"])
        question = original["questions"][-1]
        self.store.save_question({**question, "stem": "其他编辑已更新的共享题", "answer": "A"})
        current = self.store.get_set(payload["id"])
        tables = ("sets", "set_questions", "questions", "question_points")
        rows = {table: self.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables}
        exported = {path: path.read_bytes() for path in (self.data / "questions").rglob("*.json")}
        for revision in (None, question["revision"]):
            with self.subTest(revision=revision):
                reused = deepcopy(current)
                reused.pop("revision")
                reused.update(id="rejected-reused", weekKey="rejected-reused")
                reused["questions"][0]["stem"] = "不得写入的前置题目"
                reused["questions"][-1].pop("revision")
                if revision is not None:
                    reused["questions"][-1]["revision"] = revision
                with self.assertRaisesRegex(ValueError, f"题目 {question['id']} 的 revision 缺失或已过期"):
                    self.store.publish_set(reused)
                self.assertIsNone(self.store.get_set(reused["id"], include_unpublished=True))
                self.assertEqual(self.store.get_set(payload["id"]), current)
                self.assertEqual({table: self.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables}, rows)
                self.assertEqual({path: path.read_bytes() for path in (self.data / "questions").rglob("*.json")}, exported)


class AuthTests(AuthTestCase):
    def test_roles_survive_login_and_student_directory_excludes_staff(self) -> None:
        users = []
        for index, role in enumerate(("student", "teacher", "editor", "admin"), 1):
            with self.subTest(role=role):
                user = self.create_user(f"2026000{index}", role)
                users.append(user)
                self.assertEqual(user["role"], role)
                self.assertEqual(set(user), {"id", "studentNo", "name", "className", "role", "showStudentNo"})
                self.assertFalse(user["showStudentNo"])
                session = self.login(user)
                self.assertEqual(session["user"], user)
                self.assertEqual(self.auth.authenticate(session["token"]), user)
        self.assertEqual(self.auth.students(), [users[0]])

    def test_student_creation_rejects_role_escalation_and_unknown_roles(self) -> None:
        payload = {"studentNo": "20260001", "password": "Temporary-password-1", "name": "学生"}
        for role in ("teacher", "editor", "admin"):
            with self.subTest(role=role):
                with self.assertRaises(ValueError):
                    self.auth.create_students({**payload, "role": role})
                with self.assertRaises(ValueError):
                    self.auth.create_user({**payload, "role": role}, "student")
        for role in ("owner", "", None):
            with self.subTest(role=role), self.assertRaises(ValueError):
                self.auth.create_user(payload, role)
        self.assertEqual(self.rows("SELECT * FROM users"), [])

    def test_profile_cannot_change_identity_role_or_class(self) -> None:
        user = self.create_user()
        session = self.login(user)
        updated = self.auth.profile(user, {
            "name": "修改姓名", "showStudentNo": True, "studentNo": "forged-number",
            "id": "forged-id", "role": "admin", "className": "伪造班级",
        })
        self.assertEqual(updated, {**user, "name": "修改姓名", "showStudentNo": True})
        self.assertEqual(self.auth.authenticate(session["token"]), updated)
        with self.assertRaises(ValueError):
            self.auth.profile(updated, {"showStudentNo": "true"})

    def test_logout_revokes_only_the_target_session(self) -> None:
        user = self.create_user()
        first, second = self.login(user), self.login(user)
        self.assertNotEqual(first["token"], second["token"])
        self.auth.logout(first["token"])
        self.auth.logout(first["token"])
        self.assertIsNone(self.auth.authenticate(first["token"]))
        self.assertEqual(self.auth.authenticate(second["token"]), user)
        self.assertIsNone(self.auth.authenticate("not-a-token"))

    def test_password_change_keeps_current_session_and_revokes_others(self) -> None:
        user = self.create_user()
        other = self.create_user("20260002")
        current, previous, unrelated = self.login(user), self.login(user), self.login(other)
        with self.assertRaises(ValueError):
            self.auth.password(user, {
                "oldPassword": "wrong-password", "newPassword": "Changed-password-2",
            }, current["token"])
        self.assertEqual(self.auth.authenticate(previous["token"]), user)
        self.auth.password(user, {
            "oldPassword": "Original-password-1", "newPassword": "Changed-password-2",
        }, current["token"])
        self.auth = AuthService(CatalogStore(self.data))
        self.assertEqual(self.auth.authenticate(current["token"]), user)
        self.assertIsNone(self.auth.authenticate(previous["token"]))
        self.assertEqual(self.auth.authenticate(unrelated["token"]), other)
        with self.assertRaises(ValueError):
            self.login(user)
        self.assertEqual(self.login(user, "Changed-password-2")["user"], user)
        with self.assertRaises(ValueError):
            self.auth.password(user, {
                "oldPassword": "Changed-password-2", "newPassword": "Another-password-3",
            }, previous["token"])

    def test_student_reset_revokes_all_sessions_but_cannot_reset_staff(self) -> None:
        user = self.create_user()
        sessions = [self.login(user), self.login(user)]
        self.auth.reset_student({"id": user["id"], "password": "Reset-password-2"})
        for session in sessions:
            self.assertIsNone(self.auth.authenticate(session["token"]))
        with self.assertRaises(ValueError):
            self.login(user)
        self.assertEqual(self.login(user, "Reset-password-2")["user"], user)
        for index, role in enumerate(("teacher", "editor", "admin"), 2):
            staff = self.create_user(f"2026000{index}", role)
            with self.subTest(role=role), self.assertRaises(ValueError):
                self.auth.reset_student({"id": staff["id"], "password": "Reset-password-2"})
            self.assertEqual(self.login(staff)["user"], staff)

    def test_batch_creation_keeps_successes_and_reports_individual_errors(self) -> None:
        existing = self.create_user()
        valid = {"password": "Batch-password-1", "name": "批量学生", "className": "二班"}
        result = self.auth.create_students({"students": [
            {**valid, "studentNo": "20260002"},
            {**valid, "studentNo": existing["studentNo"]},
            {**valid, "studentNo": "20260002"},
            {**valid, "studentNo": "20260003", "password": "short"},
            {**valid, "studentNo": "20260004", "role": "admin"},
            None,
            {**valid, "studentNo": "20260005"},
        ]})
        self.assertEqual([user["studentNo"] for user in result["created"]], ["20260002", "20260005"])
        self.assertTrue(all(user["role"] == "student" for user in result["created"]))
        self.assertEqual(
            [error["studentNo"] for error in result["errors"]],
            ["20260001", "20260002", "20260003", "20260004", ""],
        )
        for error in result["errors"]:
            self.assertEqual(set(error), {"studentNo", "error"})
            self.assertIsInstance(error["error"], str)
            self.assertTrue(error["error"])
        self.assertEqual({user["studentNo"] for user in self.auth.students()}, {"20260001", "20260002", "20260005"})
        self.assertEqual(self.login(existing)["user"], existing)
        for user in result["created"]:
            self.assertEqual(self.login(user, "Batch-password-1")["user"], user)

    def test_invalid_batch_shape_and_size_do_not_create_accounts(self) -> None:
        for students in ([], "invalid", {}, None, [{}] * (STUDENT_BATCH_LIMIT + 1)):
            with self.subTest(kind=type(students).__name__), self.assertRaises(ValueError):
                self.auth.create_students({"students": students})
        for payload in (None, [], "invalid"):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                self.auth.create_students(payload)
        self.assertEqual(self.auth.students(), [])


class PracticeTests(AuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.practice = PracticeService(self.store)
        self.user = self.create_user()
        self.payload = self.set_payload()
        self.set_id = self.payload["id"]
        self.store.publish_set(self.payload)
        self.qids = [question["id"] for question in self.payload["questions"]]
        self.answers = {question["id"]: question["answer"] for question in self.payload["questions"]}

    def start(self, user: dict | None = None, **payload) -> dict:
        return self.practice.start(
            self.user if user is None else user, {"setId": self.set_id, "mode": "ranked", **payload},
        )

    def check(self, session: dict, qid: str, answer: str, user: dict | None = None) -> dict:
        return self.practice.check(
            self.user if user is None else user, {"sessionId": session["sessionId"], "qid": qid, "answer": answer},
        )

    def finish(self, session: dict, answers: dict, user: dict | None = None) -> dict:
        for qid, answer in answers.items():
            self.check(session, qid, answer, user)
        return self.practice.submit(self.user if user is None else user, {"sessionId": session["sessionId"]})

    def race(self, operation, values: list) -> list:
        barrier = threading.Barrier(len(values))

        def run(value):
            barrier.wait(timeout=10)
            return operation(value)

        with ThreadPoolExecutor(max_workers=len(values)) as pool:
            futures = [pool.submit(run, value) for value in values]
            return [future.result(timeout=30) for future in futures]

    def statistics_fixture(self) -> dict:
        self.finish(self.start(), {self.qids[0]: "A", self.qids[1]: "B"})
        pending = self.start(mode="practice")
        first = self.check(pending, self.qids[0], "C")
        self.assertEqual(self.check(pending, self.qids[0], "B"), first)
        other = self.create_user("20260002", class_name="二班")
        self.finish(self.start(other), {self.qids[0]: "D", self.qids[1]: "A"}, other)
        return pending

    def test_start_uses_server_scope_and_does_not_expose_answers(self) -> None:
        session = self.start(
            userId="forged-user", student={"id": "forged-user"},
            questions=[{"id": "forged-question", "answer": "D"}], score=999999,
        )
        self.assertEqual([question["id"] for question in session["questions"]], self.qids)
        self.assertEqual(session["set"]["questionCount"], 4)
        self.assertEqual(session["set"]["totalScore"], 100)
        self.assertEqual(session["set"]["revision"], self.store.get_set(self.set_id)["revision"])
        for question in session["questions"]:
            self.assertNotIn("answer", question)
            self.assertNotIn("explanation", question)
        saved = self.rows("SELECT user_id, question_count, score FROM practice_sessions WHERE id=?", (session["sessionId"],))[0]
        self.assertEqual(saved, {"user_id": self.user["id"], "question_count": 4, "score": 0})

    def test_login_ownership_and_question_membership_are_required(self) -> None:
        for user in (None, {}, {"id": ""}):
            with self.subTest(user=user), self.assertRaises(ValueError):
                self.practice.start(user, {"setId": self.set_id})
        session = self.start()
        other = self.create_user("20260002")
        with self.assertRaises(ValueError):
            self.check(session, self.qids[0], "A", other)
        with self.assertRaises(ValueError):
            self.practice.submit(other, {"sessionId": session["sessionId"], "userId": self.user["id"]})
        with self.assertRaises(ValueError):
            self.check(session, "unrelated-question", "A")
        level = self.start(mode="practice", level="L1")
        with self.assertRaises(ValueError):
            self.check(level, self.qids[2], "C")
        self.assertEqual(self.practice.progress(other, self.set_id), {"attempts": {}, "best": 0, "history": []})

    def test_invalid_modes_levels_and_unpublished_sets_cannot_start(self) -> None:
        for payload in (
            {"mode": "unknown"}, {"mode": "ranked", "level": "L1"},
            {"mode": "practice", "level": "missing-level"}, {"setId": "missing-set"},
        ):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                self.start(**payload)
        self.store.unpublish(self.set_id)
        with self.assertRaises(ValueError):
            self.start()
        self.assertEqual(self.rows("SELECT * FROM practice_sessions"), [])

    def test_first_answer_locks_and_submission_ignores_client_scores(self) -> None:
        session = self.start()
        first = self.check(session, self.qids[0], "B")
        self.assertFalse(first["isCorrect"])
        self.assertEqual(self.check(session, self.qids[0], "A"), first)
        self.check(session, self.qids[1], "B")
        self.check(session, self.qids[2], "C")
        last = self.check(session, self.qids[3], "A")
        self.assertEqual((last["currentScore"], last["combo"], last["comboMax"]), (52, 0, 2))
        result = self.practice.submit(self.user, {
            "sessionId": session["sessionId"], "score": 999999, "baseScore": 999999,
            "correct": 4, "total": 1, "answers": self.answers, "student": {"id": "forged-user"},
        })
        self.assertEqual(
            (result["score"], result["baseScore"], result["correct"], result["total"], result["comboMax"]), (52, 50, 2, 4, 2),
        )
        self.assertEqual([detail["userAnswer"] for detail in result["detail"]], ["B", "B", "C", "A"])
        self.assertEqual([detail["score"] for detail in result["detail"]], [0, 20, 32, 0])
        progress = self.practice.progress(self.user, self.set_id)
        self.assertEqual(progress["best"], 52)
        self.assertEqual(progress["attempts"][self.qids[0]]["selected"], "B")
        self.assertFalse(progress["attempts"][self.qids[0]]["correct"])
        self.assertEqual(len(progress["history"]), 1)

    def test_snapshots_survive_content_changes_unpublishing_and_restart(self) -> None:
        session = self.start(requestId="snapshot-request")
        saved = self.rows("SELECT revision, set_meta_json FROM practice_sessions WHERE id=?", (session["sessionId"],))[0]
        saved_questions = self.rows(
            "SELECT question_json FROM practice_questions WHERE session_id=? ORDER BY position", (session["sessionId"],),
        )
        self.assertEqual(saved["revision"], session["set"]["revision"])
        self.assertEqual(json.loads(saved["set_meta_json"]), session["set"])
        self.assertEqual(json.loads(saved_questions[0]["question_json"])["stem"], self.payload["questions"][0]["stem"])
        changed = self.store.get_set(self.set_id)
        changed.update(title="更新后的题集", durationSec=120)
        changed["questions"][0].update(
            stem="更新后的题干", answer="D", explanation="更新后的解析", knowledge=["新考点"],
            number=101, level="新关卡", score=80,
        )
        updated = self.store.publish_set(changed)
        self.assertNotEqual(updated["revision"], session["set"]["revision"])
        newer = self.start()
        self.assertEqual(newer["questions"][0]["stem"], "更新后的题干")
        self.assertEqual(newer["set"]["revision"], updated["revision"])
        self.store.unpublish(self.set_id)
        self.store = CatalogStore(self.data)
        self.auth = AuthService(self.store)
        self.practice = PracticeService(self.store)
        self.assertEqual(self.start(requestId="snapshot-request"), session)
        feedback = self.check(session, self.qids[0], "A")
        self.assertTrue(feedback["isCorrect"])
        self.assertEqual(feedback["explanation"], self.payload["questions"][0]["explanation"])
        self.assertEqual(feedback["knowledge"], ["细胞"])
        result = self.finish(session, {})
        self.assertEqual(result["baseScore"], 10)
        self.assertEqual(result["detail"][0]["number"], 1)
        self.assertEqual(result["detail"][0]["correctAnswer"], "A")
        self.assertEqual(self.practice.progress(self.user, self.set_id)["history"][0]["title"], self.payload["title"])
        self.assertEqual(self.rows(
            "SELECT question_json FROM practice_questions WHERE session_id=? ORDER BY position", (session["sessionId"],),
        ), saved_questions)
        self.assertEqual(PracticeService(CatalogStore(self.data)).submit(self.user, {"sessionId": session["sessionId"]}), result)

    def test_concurrent_starts_are_idempotent_and_keys_are_user_scoped(self) -> None:
        results = self.race(lambda _: self.start(idempotencyKey="parallel-start"), list(range(6)))
        self.assertTrue(all(result == results[0] for result in results))
        self.assertEqual(self.rows("SELECT COUNT(*) AS count FROM practice_sessions")[0]["count"], 1)
        self.assertEqual(self.rows("SELECT COUNT(*) AS count FROM practice_questions")[0]["count"], 4)
        self.assertEqual(self.start(requestId="parallel-start"), results[0])
        with self.assertRaises(ValueError):
            self.start(requestId="parallel-start", mode="practice")
        other = self.create_user("20260002")
        self.assertNotEqual(self.start(other, requestId="parallel-start")["sessionId"], results[0]["sessionId"])
        self.assertEqual(self.rows("SELECT COUNT(*) AS count FROM practice_sessions")[0]["count"], 2)

    def test_concurrent_answers_lock_one_response_without_double_scoring(self) -> None:
        session = self.start()
        results = self.race(lambda answer: self.check(session, self.qids[0], answer), ["A", "B", "A", "C", "D", "A"])
        first = results[0]
        self.assertTrue(all(result == first for result in results))
        expected = 10 if first["userAnswer"] == "A" else 0
        self.assertEqual(first["isCorrect"], first["userAnswer"] == "A")
        self.assertEqual((first["score"], first["currentScore"]), (expected, expected))
        answered = self.rows(
            "SELECT selected, answer_seq, feedback_json FROM practice_questions WHERE session_id=? AND answered_at IS NOT NULL",
            (session["sessionId"],),
        )
        self.assertEqual(len(answered), 1)
        self.assertEqual(answered[0]["selected"], first["userAnswer"])
        self.assertEqual(answered[0]["answer_seq"], 1)
        self.assertEqual(json.loads(answered[0]["feedback_json"]), first)
        result = self.finish(session, {})
        self.assertEqual((result["score"], result["baseScore"], result["correct"]), (expected, expected, int(expected > 0)))

    def test_concurrent_submissions_return_one_persisted_result(self) -> None:
        session = self.start()
        feedback = self.check(session, self.qids[0], "A")
        self.check(session, self.qids[1], "B")
        results = self.race(lambda _: self.practice.submit(self.user, {"sessionId": session["sessionId"]}), list(range(6)))
        self.assertTrue(all(result == results[0] for result in results))
        self.assertEqual((results[0]["score"], results[0]["baseScore"]), (32, 30))
        saved = self.rows("SELECT result_json FROM practice_sessions WHERE id=?", (session["sessionId"],))
        self.assertEqual(len(saved), 1)
        self.assertEqual(json.loads(saved[0]["result_json"]), results[0])
        self.assertEqual(len(self.practice.progress(self.user, self.set_id)["history"]), 1)
        self.assertEqual(len(self.practice.attempts(self.set_id)["attempts"]), 1)
        self.assertEqual(self.check(session, self.qids[0], "D"), feedback)
        with self.assertRaises(ValueError):
            self.check(session, self.qids[2], "C")

    def test_levels_and_practice_stay_off_boards_but_keep_history(self) -> None:
        level = self.start(mode="practice", level="L1")
        self.assertEqual([question["id"] for question in level["questions"]], self.qids[:2])
        level_result = self.finish(level, {qid: self.answers[qid] for qid in self.qids[:2]})
        practice_result = self.finish(self.start(mode="practice"), self.answers)
        self.assertEqual(level_result["total"], 2)
        self.assertFalse(level_result["ranked"])
        self.assertFalse(practice_result["ranked"])
        for scope in ("week", "total"):
            self.assertEqual(self.practice.board(scope, self.set_id, self.user)["rows"], [])
        history = self.practice.progress(self.user, self.set_id)["history"]
        self.assertEqual(
            {(item["mode"], item["level"], item["total"]) for item in history},
            {("practice", "L1", 2), ("practice", "", 4)},
        )
        ranked = self.finish(self.start(), self.answers)
        self.assertTrue(ranked["ranked"])
        for scope in ("week", "total"):
            rows = self.practice.board(scope, self.set_id, self.user)["rows"]
            self.assertEqual(len(rows), 1)
            self.assertEqual((rows[0]["score"], rows[0]["total"]), (ranked["score"], 4))
        self.assertEqual(len(self.practice.attempts(self.set_id)["attempts"]), 3)

    def test_boards_use_best_attempt_per_set_without_summing_retries(self) -> None:
        best = self.finish(self.start(), self.answers)
        self.finish(self.start(), {self.qids[0]: "A"})
        second = self.set_payload("second-set")
        self.store.publish_set(second)
        other = self.start(setId=second["id"])
        second_result = self.finish(other, {second["questions"][0]["id"]: "A"})
        week = self.practice.board("week", self.set_id, self.user)["rows"]
        total = self.practice.board("total", "", self.user)["rows"]
        self.assertEqual(len(week), 1)
        self.assertEqual(week[0]["score"], best["score"])
        self.assertEqual(week[0]["rank"], 1)
        self.assertTrue(week[0]["isMe"])
        self.assertEqual(len(total), 1)
        self.assertEqual(total[0]["score"], best["score"] + second_result["score"])
        self.assertEqual((total[0]["correct"], total[0]["total"]), (5, 8))

    def test_board_hides_student_numbers_by_default_and_after_opt_out(self) -> None:
        self.finish(self.start(), self.answers)
        expected_keys = {"rank", "name", "className", "studentNo", "score", "correct", "total", "isMe"}
        for scope in ("week", "total"):
            board = self.practice.board(scope, self.set_id)
            self.assertEqual(board["rows"][0]["studentNo"], "")
            self.assertEqual(set(board["rows"][0]), expected_keys)
            self.assertNotIn(self.user["studentNo"], json.dumps(board))
            self.assertNotIn(self.user["id"], json.dumps(board))
        self.user = self.auth.profile(self.user, {"showStudentNo": True})
        self.finish(self.start(), self.answers)
        self.user = self.auth.profile(self.user, {"showStudentNo": False})
        for scope in ("week", "total"):
            self.assertEqual(self.practice.board(scope, self.set_id)["rows"][0]["studentNo"], "")

    def test_board_opt_in_masks_the_last_two_digits(self) -> None:
        self.user = self.auth.profile(self.user, {"showStudentNo": True})
        self.finish(self.start(), self.answers)
        for scope in ("week", "total"):
            with self.subTest(scope=scope):
                board = self.practice.board(scope, self.set_id, self.user)
                row = board["rows"][0]
                self.assertNotIn(self.user["studentNo"], json.dumps(board))
                self.assertNotIn(self.user["id"], json.dumps(board))
                self.assertTrue(row["isMe"])
                self.assertEqual(row["studentNo"], self.user["studentNo"][:-2] + "**")

    def test_submission_accuracy_is_a_zero_to_one_ratio(self) -> None:
        for correct in (0, 1, 4):
            with self.subTest(correct=correct):
                answers = {qid: self.answers[qid] for qid in self.qids[:correct]}
                result = self.finish(self.start(mode="practice"), answers)
                self.assertEqual((result["correct"], result["total"]), (correct, 4))
                self.assertGreaterEqual(result["accuracy"], 0)
                self.assertLessEqual(result["accuracy"], 1)
                self.assertAlmostEqual(result["accuracy"], correct / 4)

    def test_stats_use_base_scores_and_include_unsubmitted_answers(self) -> None:
        pending = self.statistics_fixture()
        stats = self.practice.stats(self.set_id)
        self.assertEqual(
            {key: stats[key] for key in ("attempts", "students", "avgScore", "maxScore", "minScore")},
            {"attempts": 2, "students": 2, "avgScore": 15, "maxScore": 30, "minScore": 0},
        )
        questions = {question["qid"]: question for question in stats["questions"]}
        self.assertEqual([(questions[qid]["answered"], questions[qid]["correct"]) for qid in self.qids], [(3, 1), (2, 1), (0, 0), (0, 0)])
        knowledge = {point["name"]: point for point in stats["knowledge"]}
        self.assertEqual((knowledge["细胞"]["answered"], knowledge["细胞"]["correct"]), (5, 2))
        self.assertEqual((knowledge["遗传"]["answered"], knowledge["遗传"]["correct"]), (2, 1))
        filtered = self.practice.stats(self.set_id, "一班")
        self.assertEqual((filtered["attempts"], filtered["students"], filtered["avgScore"]), (1, 1, 30))
        self.assertEqual([(item["answered"], item["correct"]) for item in filtered["questions"]], [(2, 1), (1, 1), (0, 0), (0, 0)])
        attempts = self.practice.attempts(self.set_id, "一班")["attempts"]
        self.assertEqual(len(attempts), 1)
        self.assertEqual((attempts[0]["score"], attempts[0]["baseScore"], attempts[0]["studentNo"]), (32, 30, self.user["studentNo"]))
        self.assertNotIn(pending["sessionId"], {item["id"] for item in self.practice.attempts()["attempts"]})

    def test_stats_options_are_selection_counts_not_option_text(self) -> None:
        self.statistics_fixture()
        expected = (
            ("", [{"A": 1, "B": 0, "C": 1, "D": 1}, {"A": 1, "B": 1, "C": 0, "D": 0}]),
            ("一班", [{"A": 1, "B": 0, "C": 1, "D": 0}, {"A": 0, "B": 1, "C": 0, "D": 0}]),
        )
        for class_name, counts in expected:
            stats = self.practice.stats(self.set_id, class_name)
            questions = {question["qid"]: question for question in stats["questions"]}
            counts += [{letter: 0 for letter in "ABCD"} for _ in range(2)]
            for qid, options in zip(self.qids, counts):
                with self.subTest(class_name=class_name, qid=qid):
                    self.assertEqual(questions[qid]["options"], options)
                    self.assertTrue(all(type(count) is int for count in questions[qid]["options"].values()))
                    self.assertEqual(sum(questions[qid]["options"].values()), questions[qid]["answered"])

    def test_question_and_knowledge_accuracy_are_zero_to_one_ratios(self) -> None:
        self.statistics_fixture()
        stats = self.practice.stats(self.set_id)
        for kind in ("questions", "knowledge"):
            for item in stats[kind]:
                with self.subTest(kind=kind, item=item.get("qid", item.get("name"))):
                    expected = item["correct"] / item["answered"] if item["answered"] else 0
                    self.assertGreaterEqual(item["accuracy"], 0)
                    self.assertLessEqual(item["accuracy"], 1)
                    self.assertAlmostEqual(item["accuracy"], expected)


if __name__ == "__main__":
    unittest.main()
