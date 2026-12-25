-- Accounts and everything that belongs to one. News events live on the ingest server; rows here
-- that point at an event keep their own copy of it, so they still read after the event expires.
-- Times are Unix milliseconds.

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  recovery_hash TEXT,                          -- SHA-256 of the one-time recovery code
  created_at    INTEGER NOT NULL,
  pushed_at     INTEGER NOT NULL DEFAULT 0     -- last push notification
);

CREATE TABLE passkeys (
  id           TEXT PRIMARY KEY,               -- WebAuthn credential id, base64url
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key   BLOB NOT NULL,
  counter      INTEGER NOT NULL,
  transports   TEXT NOT NULL DEFAULT '[]',
  name         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX passkeys_user ON passkeys (user_id);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,                 -- SHA-256 of the cookie value
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- One WebAuthn ceremony in progress: single use, five minutes.
CREATE TABLE ceremonies (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('register', 'login')),
  challenge  TEXT NOT NULL,
  user_id    TEXT,                             -- register: the account the passkey will belong to
  name       TEXT,                             -- register: the new account's name; NULL when adding a passkey
  expires_at INTEGER NOT NULL
);
CREATE INDEX ceremonies_expires ON ceremonies (expires_at);

CREATE TABLE watches (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  query         TEXT NOT NULL,                 -- as typed
  text          TEXT NOT NULL DEFAULT '',      -- free words left after the filters below
  countries     TEXT NOT NULL DEFAULT '[]',
  categories    TEXT NOT NULL DEFAULT '[]',
  min_severity  INTEGER NOT NULL DEFAULT 0,
  notify        INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  checked_to    INTEGER NOT NULL,              -- events changed up to here have been checked
  last_match_at INTEGER
);
CREATE INDEX watches_user ON watches (user_id);

-- Each event is judged once per watch, match or not.
CREATE TABLE watch_checks (
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (watch_id, event_id)
) WITHOUT ROWID;
CREATE INDEX watch_checks_at ON watch_checks (at);

CREATE TABLE alerts (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  watch_id   TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  event_id   INTEGER NOT NULL,
  event      TEXT NOT NULL,                    -- DeskEvent
  created_at INTEGER NOT NULL,
  read_at    INTEGER,
  pushed     INTEGER NOT NULL DEFAULT 0,       -- went out as a notification
  UNIQUE (watch_id, event_id)
);
CREATE INDEX alerts_user ON alerts (user_id, created_at DESC);
CREATE INDEX alerts_event ON alerts (event_id);
CREATE INDEX alerts_unpushed ON alerts (created_at) WHERE pushed = 0;

-- Browsers to notify. Each ends with the session that turned it on.
CREATE TABLE push_subs (
  endpoint   TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session    TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX push_subs_user ON push_subs (user_id);
CREATE INDEX push_subs_session ON push_subs (session);

CREATE TABLE saved (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id   INTEGER NOT NULL,
  event      TEXT NOT NULL,                    -- DeskEvent
  note       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, event_id)
) WITHOUT ROWID;
CREATE INDEX saved_event ON saved (event_id);

-- What the ingest server should keep past its 30 days. Rows wait here until it has confirmed.
CREATE TABLE pins (
  event_id INTEGER PRIMARY KEY,
  want     INTEGER NOT NULL,
  synced   INTEGER NOT NULL DEFAULT 0,
  tries    INTEGER NOT NULL DEFAULT 0,
  next_try INTEGER NOT NULL DEFAULT 0
);

-- Answers are kept 30 days: repeat questions reuse a fresh one, follow-ups and reports read them back.
CREATE TABLE answers (
  id         TEXT PRIMARY KEY,
  key        TEXT NOT NULL,                    -- hash of the question, its filters and what it follows
  question   TEXT NOT NULL,
  text       TEXT NOT NULL,
  events     TEXT NOT NULL,                    -- Cited[]
  created_at INTEGER NOT NULL
);
CREATE INDEX answers_key ON answers (key, created_at DESC);
CREATE INDEX answers_created ON answers (created_at);

CREATE TABLE reports (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  question   TEXT NOT NULL,
  text       TEXT NOT NULL,
  events     TEXT NOT NULL,                    -- Cited[]
  created_at INTEGER NOT NULL
);
CREATE INDEX reports_user ON reports (user_id, created_at DESC);

CREATE TABLE briefs (
  day        TEXT PRIMARY KEY,                 -- UTC, YYYY-MM-DD
  title      TEXT NOT NULL,
  text       TEXT NOT NULL,
  events     TEXT NOT NULL,                    -- Cited[]
  created_at INTEGER NOT NULL
);

-- Questions per asker per UTC day. `who` is a user id, or a keyed hash of the address when signed out.
CREATE TABLE asks (
  day TEXT NOT NULL,
  who TEXT NOT NULL,
  n   INTEGER NOT NULL,
  PRIMARY KEY (day, who)
) WITHOUT ROWID;

-- Workers AI neurons the Worker has used per UTC day and kind of work. The ingest server meters its own.
CREATE TABLE ai_usage (
  day     TEXT NOT NULL,
  payer   TEXT NOT NULL,
  neurons REAL NOT NULL,
  PRIMARY KEY (day, payer)
) WITHOUT ROWID;
