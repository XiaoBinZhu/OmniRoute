CREATE TABLE IF NOT EXISTS nest_billing_event_source (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  id TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS nest_billing_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  ticket TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('admitted', 'settlement')),
  delivery TEXT NOT NULL CHECK (delivery IN ('push', 'pull')),
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (ticket, kind)
);
