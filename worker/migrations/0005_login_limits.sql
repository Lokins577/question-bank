CREATE TABLE IF NOT EXISTS login_limits (
  key TEXT PRIMARY KEY NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  window_start REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS login_limits_window ON login_limits(window_start);
