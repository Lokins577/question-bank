-- 题库端草稿：与线上的 sets/set_questions 完全隔离，发布时整体覆盖并清理。
CREATE TABLE set_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
