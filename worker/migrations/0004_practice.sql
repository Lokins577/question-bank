CREATE TABLE IF NOT EXISTS practice_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  request_key TEXT,
  set_id TEXT NOT NULL,
  set_title TEXT NOT NULL,
  set_meta_json TEXT NOT NULL,
  student_no TEXT NOT NULL,
  name TEXT NOT NULL,
  class_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('ranked','practice')),
  level TEXT NOT NULL,
  question_count INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  submitted_at TEXT,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  base_score INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  current_combo INTEGER NOT NULL DEFAULT 0,
  combo_max INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, request_key)
);

CREATE TABLE IF NOT EXISTS practice_questions (
  session_id TEXT NOT NULL REFERENCES practice_sessions(id) ON DELETE CASCADE,
  qid TEXT NOT NULL,
  position INTEGER NOT NULL,
  question_json TEXT NOT NULL,
  answer TEXT NOT NULL,
  base_score INTEGER NOT NULL,
  selected TEXT,
  answered_at TEXT,
  earned_score INTEGER NOT NULL DEFAULT 0,
  current_score INTEGER,
  combo INTEGER,
  combo_max INTEGER,
  PRIMARY KEY(session_id, qid)
);

CREATE INDEX IF NOT EXISTS practice_user_set ON practice_sessions(user_id, set_id, started_at DESC);
CREATE INDEX IF NOT EXISTS practice_set_class ON practice_sessions(set_id, class_name, submitted_at DESC);
CREATE INDEX IF NOT EXISTS practice_recent ON practice_sessions(submitted_at DESC, id DESC) WHERE submitted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS practice_best ON practice_sessions(set_id, user_id, score DESC, duration_sec, submitted_at, id)
  WHERE mode='ranked' AND submitted_at IS NOT NULL;

-- A first answer and its session totals are one atomic write, including on retries.
CREATE TRIGGER IF NOT EXISTS practice_record_answer
AFTER UPDATE OF selected ON practice_questions
WHEN OLD.selected IS NULL AND NEW.selected IS NOT NULL
BEGIN
  UPDATE practice_sessions SET
    score = NEW.current_score,
    base_score = base_score + CASE WHEN NEW.selected = NEW.answer THEN NEW.base_score ELSE 0 END,
    correct = correct + (NEW.selected = NEW.answer),
    current_combo = NEW.combo,
    combo_max = NEW.combo_max
  WHERE id = NEW.session_id;
END;
