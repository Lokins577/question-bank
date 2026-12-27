CREATE TABLE cloze_state (id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, version INTEGER NOT NULL CONSTRAINT cloze_snapshot CHECK(version>=0));
INSERT INTO cloze_state VALUES(1,'0',0);
CREATE TABLE cloze_documents (kind TEXT NOT NULL, key TEXT NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,key,part));
CREATE TABLE cloze_packs (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, book TEXT NOT NULL, chapter TEXT NOT NULL, count INTEGER NOT NULL, revision TEXT NOT NULL, position INTEGER NOT NULL);
CREATE TABLE cloze_points (point_id TEXT PRIMARY KEY NOT NULL REFERENCES points(id));
CREATE TABLE cloze_attempts (user_id TEXT NOT NULL REFERENCES users(id), request_id TEXT NOT NULL, digest TEXT NOT NULL, title TEXT NOT NULL, correct INTEGER NOT NULL, total INTEGER NOT NULL, mistakes TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(user_id,request_id));
CREATE INDEX cloze_attempts_recent ON cloze_attempts(created_at DESC);
