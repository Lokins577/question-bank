from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from server.catalog import CatalogStore


class CatalogCacheTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="bioquest-catalog-cache-")
        self.addCleanup(self.temporary.cleanup)
        self.data = Path(self.temporary.name) / "data"
        self.store = CatalogStore(self.data)
        self.peer = CatalogStore(self.data)
        self.point = self.store.save_entity("point", {
            "id": "cache-point", "pointSetId": self.store.save_entity("pointSet", {
                "id": "cache-point-set", "bankId": "bank_bio", "name": "缓存测试考点集",
            })["id"], "name": "原始考点",
        })
        original = self.store.publish_set(self.set_payload("cache-first", linked=True))
        reused = deepcopy(original)
        reused.update(id="cache-second", weekKey="cache-second", title="复用共享题")
        reused.pop("revision")
        for number, question in enumerate(reused["questions"], 101):
            question.update(number=number, level="复用关卡", score=7)
        self.store.publish_set(reused)
        self.store.publish_set(self.set_payload("cache-independent"))
        self.set_ids = ("cache-first", "cache-second", "cache-independent")
        self.shared_ids = self.set_ids[:2]
        self.shared_qid = original["questions"][0]["id"]

    def set_payload(
        self, set_id: str, *, bank_id: str = "bank_bio", library_id: str = "lib_weekly",
        question_count: int = 4, linked: bool = False,
    ) -> dict:
        return {
            "id": set_id, "weekKey": set_id, "title": f"缓存测试-{set_id}", "subtitle": "临时数据",
            "bankId": bank_id, "libraryId": library_id, "durationSec": 600, "published": True,
            "questions": [
                {
                    "id": f"{set_id}-q{number}", "bankId": bank_id, "number": number,
                    "type": "single_choice", "stem": f"第 {number} 题的题干",
                    "options": {letter: f"第 {number} 题选项 {letter}" for letter in "ABCD"},
                    "answer": "ABCD"[(number - 1) % 4], "explanation": f"第 {number} 题的解析",
                    "difficulty": 0.85, "source": "缓存测试", "knowledge": [f"自由考点-{number}"],
                    "knowledgeIds": [self.point["id"]] if linked and number == 1 else [],
                    "image": "", "level": "L1" if number <= 2 else "L2", "score": number * 10,
                }
                for number in range(1, question_count + 1)
            ],
        }

    def cache_rows(self) -> dict[str, str]:
        with self.peer._conn() as conn:
            return dict(conn.execute("SELECT set_id, meta_json FROM catalog_set_meta ORDER BY set_id"))

    def snapshot(self) -> dict:
        with self.peer._conn() as conn:
            return {
                table: [dict(row) for row in conn.execute(f"SELECT * FROM {table} ORDER BY rowid")]
                for table in ("sets", "set_questions", "questions", "question_points", "catalog_set_meta")
            }

    @staticmethod
    def bank_sets(banks: list[dict]) -> list[dict]:
        return [item for bank in banks for library in bank["libraries"] for item in library["sets"]]

    def assert_public_metadata(self) -> dict[str, dict]:
        expected = {}
        for set_id in self.set_ids:
            detail = self.store.get_set(set_id, include_unpublished=True)
            if detail["published"]:
                expected[set_id] = {key: value for key, value in detail.items() if key != "questions"}
        for reader in (self.store, self.peer):
            for listing in (reader.list_sets(), self.bank_sets(reader.list_banks())):
                self.assertEqual(len(listing), len(expected))
                self.assertEqual({item["id"]: item for item in listing}, expected)
        self.assertEqual({key: json.loads(value) for key, value in self.cache_rows().items()}, expected)
        return expected

    def hot_listing(self, reader: CatalogStore, method: str) -> tuple[list[dict], list[str]]:
        statements = []
        connect = reader._conn

        def authorize(action, table, column, database, trigger):
            if action == sqlite3.SQLITE_READ and table in {"questions", "set_questions", "question_points", "points"}:
                return sqlite3.SQLITE_DENY
            if action in (sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_DELETE):
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        def observed_connection():
            conn = connect()
            conn.set_trace_callback(statements.append)
            conn.set_authorizer(authorize)
            return conn

        with (
            patch.object(reader, "_conn", side_effect=observed_connection),
            patch.object(CatalogStore, "_load_set", side_effect=AssertionError("列表热路径不得加载题集正文")),
            patch.object(CatalogStore, "_read_question", side_effect=AssertionError("列表热路径不得加载单题正文")),
            patch.object(Path, "open", side_effect=AssertionError("列表热路径不得读取正文文件")),
        ):
            result = getattr(reader, method)()
        selects = [sql for sql in statements if sql.lstrip().upper().startswith(("SELECT", "WITH"))]
        self.assertEqual(len(selects), {"list_sets": 1, "list_banks": 3}[method], statements)
        return result, selects

    def test_cold_and_warm_lists_cache_exact_detail_fields_and_revision(self) -> None:
        self.assertEqual(self.cache_rows(), {})
        for method in ("list_sets", "list_banks"):
            with self.subTest(method=method):
                with self.peer._write() as conn:
                    conn.execute("DELETE FROM catalog_set_meta")
                listing = getattr(self.store, method)()
                if method == "list_banks":
                    listing = self.bank_sets(listing)
                expected = self.assert_public_metadata()
                self.assertEqual({item["id"]: item for item in listing}, expected)
                for meta in listing:
                    self.assertEqual(set(meta), {
                        "id", "weekKey", "title", "subtitle", "libraryId", "bankId", "durationSec",
                        "totalScore", "published", "questionCount", "levels", "revision",
                    })
                    self.assertRegex(meta["revision"], r"^[a-f0-9]{64}$")
                self.assertEqual(expected["cache-first"]["levels"], [
                    {"id": "L1", "count": 2, "from": 1, "to": 2},
                    {"id": "L2", "count": 2, "from": 3, "to": 4},
                ])
                self.assertEqual(expected["cache-second"]["levels"], [
                    {"id": "复用关卡", "count": 4, "from": 101, "to": 104},
                ])
                self.assertEqual((expected["cache-first"]["questionCount"], expected["cache-first"]["totalScore"]), (4, 100))
                self.assertEqual((expected["cache-second"]["questionCount"], expected["cache-second"]["totalScore"]), (4, 28))

    def test_persisted_cache_is_reused_by_existing_and_new_instances(self) -> None:
        expected = self.assert_public_metadata()
        cached = self.cache_rows()
        for reader in (self.store, self.peer, CatalogStore(self.data)):
            for method in ("list_sets", "list_banks"):
                with self.subTest(reader=id(reader), method=method):
                    listing, _ = self.hot_listing(reader, method)
                    if method == "list_banks":
                        listing = self.bank_sets(listing)
                    self.assertEqual({item["id"]: item for item in listing}, expected)
        self.assertEqual(self.cache_rows(), cached)

    def test_returned_metadata_mutation_does_not_change_cached_values(self) -> None:
        expected = self.assert_public_metadata()
        cached = self.cache_rows()
        for reader in (self.store, self.peer):
            for listing in (reader.list_sets(), self.bank_sets(reader.list_banks())):
                listing[0].update(title="客户端修改", revision="invalid")
                listing[0]["levels"][0]["count"] = 999
                listing.clear()
        self.assertEqual(self.cache_rows(), cached)
        self.assertEqual(self.assert_public_metadata(), expected)

    def test_shared_question_edits_invalidate_only_referencing_sets_across_instances(self) -> None:
        for field, value in (("stem", "跨实例修改共享题干"), ("answer", "D"), ("explanation", "跨实例修改答案解析")):
            with self.subTest(field=field):
                before = self.assert_public_metadata()
                cached = self.cache_rows()
                question = self.peer.get_question(self.shared_qid)
                updated = self.peer.save_question({**question, field: value})
                self.assertNotEqual(updated["revision"], question["revision"])
                self.assertEqual(self.cache_rows(), {"cache-independent": cached["cache-independent"]})
                after = self.assert_public_metadata()
                for set_id in self.shared_ids:
                    self.assertNotEqual(after[set_id]["revision"], before[set_id]["revision"])
                    self.assertEqual(after[set_id], {**before[set_id], "revision": after[set_id]["revision"]})
                    current = self.store.get_set(set_id)["questions"][0]
                    self.assertEqual(current[field], value)
                    self.assertEqual(current["revision"], updated["revision"])
                self.assertEqual(after["cache-independent"], before["cache-independent"])

    def test_point_rename_invalidates_shared_sets_across_instances(self) -> None:
        before = self.assert_public_metadata()
        cached = self.cache_rows()
        original_question = self.store.get_question(self.shared_qid)
        renamed = self.peer.save_entity("point", {**self.point, "name": "修改后的考点"})
        self.assertEqual(self.cache_rows(), {"cache-independent": cached["cache-independent"]})
        after = self.assert_public_metadata()
        for set_id in self.shared_ids:
            self.assertNotEqual(after[set_id]["revision"], before[set_id]["revision"])
            question = self.store.get_set(set_id)["questions"][0]
            self.assertIn(renamed["name"], question["knowledge"])
            self.assertNotIn(self.point["name"], question["knowledge"])
            self.assertNotEqual(question["revision"], original_question["revision"])
        self.assertEqual(after["cache-independent"], before["cache-independent"])

    def test_point_relink_invalidates_both_old_and_new_referencing_sets(self) -> None:
        before = self.assert_public_metadata()
        target_qid = "cache-independent-q1"
        with self.peer._write() as conn:
            changed = conn.execute(
                "UPDATE question_points SET qid=? WHERE qid=? AND point_id=?",
                (target_qid, self.shared_qid, self.point["id"]),
            )
            self.assertEqual(changed.rowcount, 1)
        self.assertEqual(self.cache_rows(), {})
        after = self.assert_public_metadata()
        for set_id in self.set_ids:
            self.assertNotEqual(after[set_id]["revision"], before[set_id]["revision"])
        self.assertEqual(self.store.get_question(self.shared_qid)["knowledgeIds"], [])
        self.assertNotIn(self.point["name"], self.store.get_question(self.shared_qid)["knowledge"])
        self.assertEqual(self.store.get_question(target_qid)["knowledgeIds"], [self.point["id"]])
        self.assertIn(self.point["name"], self.store.get_question(target_qid)["knowledge"])

    def test_unpublish_removes_warmed_metadata_and_republish_restores_it(self) -> None:
        before = self.assert_public_metadata()
        cached = self.cache_rows()
        self.assertEqual(self.peer.unpublish("cache-first"), {"ok": True})
        self.assertEqual(self.cache_rows(), {key: value for key, value in cached.items() if key != "cache-first"})
        self.assertEqual(self.assert_public_metadata(), {key: value for key, value in before.items() if key != "cache-first"})
        for reader in (self.store, self.peer):
            self.assertIsNone(reader.get_set("cache-first"))
            self.assertIsNone(reader.play_set("cache-first"))
            draft = reader.get_set("cache-first", include_unpublished=True)
            self.assertFalse(draft["published"])
            self.assertNotEqual(draft["revision"], before["cache-first"]["revision"])
            private_meta = next(item for item in reader.list_sets(include_unpublished=True) if item["id"] == "cache-first")
            self.assertEqual(private_meta, {key: value for key, value in draft.items() if key != "questions"})
        self.peer.publish_set({**draft, "published": True})
        self.assertEqual(self.assert_public_metadata(), before)

    def test_failed_write_rolls_back_content_and_cache_invalidation(self) -> None:
        before = self.assert_public_metadata()
        rows = self.snapshot()
        exported = {path: path.read_bytes() for path in (self.data / "questions").rglob("*.json")}
        original = self.store.get_set("cache-first")
        rejected = deepcopy(original)
        rejected["title"] = "不得提交的标题"
        rejected["questions"][0]["stem"] = "不得提交的共享题干"
        upsert = self.peer._upsert_question

        def fail_after_question(conn, question, update_defaults):
            upsert(conn, question, update_defaults)
            self.assertEqual(conn.execute("SELECT set_id FROM catalog_set_meta").fetchall()[0][0], "cache-independent")
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM catalog_set_meta").fetchone()[0], 1)
            self.assertEqual(conn.execute("SELECT stem FROM questions WHERE qid=?", (self.shared_qid,)).fetchone()[0], question["stem"])
            self.assertEqual(self.store.get_set("cache-first"), original)
            self.assertEqual({item["id"]: item for item in self.store.list_sets()}, before)
            raise RuntimeError("缓存事务回滚测试")

        with (
            patch.object(self.peer, "_upsert_question", side_effect=fail_after_question) as write,
            patch.object(self.peer, "_export_questions") as export,
        ):
            with self.assertRaisesRegex(RuntimeError, "缓存事务回滚测试"):
                self.peer.publish_set(rejected)
            write.assert_called_once()
            export.assert_not_called()
        self.assertEqual(self.snapshot(), rows)
        self.assertEqual({path: path.read_bytes() for path in (self.data / "questions").rglob("*.json")}, exported)
        self.assertEqual(self.assert_public_metadata(), before)

    def test_warm_query_counts_do_not_grow_with_banks_libraries_sets_or_questions(self) -> None:
        self.assert_public_metadata()
        baseline = {method: len(self.hot_listing(self.store, method)[1]) for method in ("list_sets", "list_banks")}
        for bank_number in range(3):
            bank_id = f"cache-bank-{bank_number}"
            self.peer.save_entity("bank", {"id": bank_id, "name": f"扩容题库-{bank_number}"})
            for library_number in range(2):
                library_id = f"{bank_id}-library-{library_number}"
                self.peer.save_entity("library", {"id": library_id, "bankId": bank_id, "name": "扩容题集库"})
                for set_number in range(2):
                    self.peer.publish_set(self.set_payload(
                        f"{library_id}-set-{set_number}", bank_id=bank_id, library_id=library_id, question_count=8,
                    ))
        expected = {item["id"]: item for item in self.peer.list_sets()}
        self.assertEqual(len(expected), 15)
        self.assertEqual(len(self.cache_rows()), 15)
        for reader in (self.store, self.peer, CatalogStore(self.data)):
            for method in ("list_sets", "list_banks"):
                with self.subTest(reader=id(reader), method=method):
                    listing, queries = self.hot_listing(reader, method)
                    self.assertEqual(len(queries), baseline[method])
                    if method == "list_banks":
                        self.assertEqual(len(listing), 4)
                        self.assertEqual(sum(len(bank["libraries"]) for bank in listing), 7)
                        listing = self.bank_sets(listing)
                    self.assertEqual({item["id"]: item for item in listing}, expected)


if __name__ == "__main__":
    unittest.main()
