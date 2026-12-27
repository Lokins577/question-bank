ALTER TABLE practice_sessions ADD COLUMN request_fingerprint TEXT;
ALTER TABLE practice_sessions ADD COLUMN revision TEXT NOT NULL DEFAULT '';
ALTER TABLE practice_sessions ADD COLUMN show_student_no INTEGER NOT NULL DEFAULT 0;
ALTER TABLE practice_sessions ADD COLUMN result_json TEXT;
ALTER TABLE practice_sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 0 CONSTRAINT practice_version CHECK(version >= 0);
ALTER TABLE practice_questions ADD COLUMN feedback_json TEXT;
ALTER TABLE practice_questions ADD COLUMN answer_seq INTEGER;

UPDATE practice_sessions SET revision=COALESCE(json_extract(set_meta_json,'$.revision'),'');
CREATE INDEX IF NOT EXISTS practice_latest_answers ON practice_questions(session_id, answered_at, answer_seq);
