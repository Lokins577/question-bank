CREATE TABLE banks (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
CREATE TABLE libraries (
  id TEXT PRIMARY KEY NOT NULL, bank_id TEXT NOT NULL REFERENCES banks(id), name TEXT NOT NULL
);
CREATE INDEX libraries_bank ON libraries(bank_id);
CREATE TABLE point_sets (
  id TEXT PRIMARY KEY NOT NULL, bank_id TEXT NOT NULL REFERENCES banks(id), name TEXT NOT NULL
);
CREATE INDEX point_sets_bank ON point_sets(bank_id);
CREATE TABLE points (
  id TEXT PRIMARY KEY NOT NULL, point_set_id TEXT NOT NULL REFERENCES point_sets(id), name TEXT NOT NULL
);
CREATE INDEX points_parent ON points(point_set_id);
CREATE TABLE questions (
  qid TEXT PRIMARY KEY NOT NULL, bank_id TEXT NOT NULL REFERENCES banks(id),
  number INTEGER NOT NULL, level TEXT NOT NULL, default_score INTEGER NOT NULL,
  data TEXT NOT NULL, digest TEXT NOT NULL
);
CREATE INDEX questions_order ON questions(bank_id, number, qid);
CREATE TABLE question_points (
  qid TEXT NOT NULL REFERENCES questions(qid) ON DELETE CASCADE,
  point_id TEXT NOT NULL REFERENCES points(id), position INTEGER NOT NULL,
  PRIMARY KEY(qid, point_id), UNIQUE(qid, position)
);
CREATE INDEX question_points_point ON question_points(point_id);
CREATE TABLE sets (
  id TEXT PRIMARY KEY NOT NULL, week_key TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  subtitle TEXT NOT NULL, library_id TEXT NOT NULL REFERENCES libraries(id),
  duration_sec INTEGER NOT NULL, published INTEGER NOT NULL CHECK(published IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX sets_library ON sets(library_id);
CREATE INDEX sets_public ON sets(published, created_at, id);
CREATE TABLE set_questions (
  set_id TEXT NOT NULL REFERENCES sets(id) ON DELETE CASCADE,
  qid TEXT NOT NULL REFERENCES questions(qid), position INTEGER NOT NULL,
  number INTEGER NOT NULL, level TEXT NOT NULL, score INTEGER NOT NULL,
  PRIMARY KEY(set_id, position), UNIQUE(set_id, qid), UNIQUE(set_id, number)
);
CREATE INDEX set_questions_question ON set_questions(qid);

-- The first statement of a write batch must still see the snapshot used for validation.
CREATE TABLE catalog_version (
  id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CONSTRAINT catalog_snapshot CHECK(version>=0)
);
INSERT INTO catalog_version VALUES(1, 0);
INSERT INTO banks VALUES('bank_bio','生物题库');
INSERT INTO libraries VALUES('lib_weekly','bank_bio','每周周测');
