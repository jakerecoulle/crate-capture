-- F6: initial schema (spec §3.3, §3.4). Migrations are additive only (spec §7 rollback).
-- Times are unix seconds (REAL, wall clock); the API formats them as RFC 3339.

CREATE TABLE captures (
    capture_id     TEXT PRIMARY KEY,
    state          TEXT NOT NULL,
    sha256         TEXT NOT NULL,
    dir            TEXT NOT NULL,              -- absolute library folder of this capture
    meta           TEXT NOT NULL,              -- capture-meta/1 exactly as received (JSON)
    level          TEXT,                       -- copy of result.level; NULL until a result exists
    needs_review   INTEGER NOT NULL DEFAULT 0,
    audit          INTEGER NOT NULL DEFAULT 0,
    attempts       INTEGER NOT NULL DEFAULT 0,
    result         TEXT,                       -- result/1 (JSON)
    result_ref     TEXT,                       -- analysis-<n>.json
    clip_len_s     REAL,
    last_error     TEXT,                       -- error_body (JSON)
    last_event_seq INTEGER,                    -- latest capture.insert for this capture
    created_at     REAL NOT NULL,              -- service receive time
    updated_at     REAL NOT NULL,
    synced_at      REAL
);
CREATE INDEX captures_state_created ON captures(state, created_at);
CREATE INDEX captures_review ON captures(needs_review, level);

CREATE TABLE events (
    seq             INTEGER PRIMARY KEY AUTOINCREMENT,   -- never reused, even after pruning
    type            TEXT NOT NULL,
    capture_id      TEXT NOT NULL,
    payload         TEXT NOT NULL,
    created_at      REAL NOT NULL,
    created_offline INTEGER NOT NULL DEFAULT 0,
    fresh           INTEGER NOT NULL DEFAULT 0,          -- redelivered by the user: never stale
    acked_at        REAL,
    ack_status      TEXT,
    ack_instance    TEXT,
    ack_body        TEXT
);
CREATE INDEX events_pending ON events(type, acked_at, seq);
CREATE INDEX events_capture ON events(capture_id, seq);

CREATE TABLE cursors (
    role           TEXT PRIMARY KEY,                     -- 'inserter'
    seq            INTEGER NOT NULL DEFAULT 0,               -- every event <= seq is done (ruling A4)
    delivered_seq  INTEGER NOT NULL DEFAULT 0,               -- highest seq returned to the lease holder
    lease_instance TEXT,
    lease_seen_at  REAL,
    last_poll_at   REAL                                  -- last poll by any role=inserter instance
);
INSERT INTO cursors(role, seq) VALUES ('inserter', 0);

CREATE TABLE instances (
    instance      TEXT PRIMARY KEY,
    first_seen_at REAL NOT NULL,
    last_seen_at  REAL NOT NULL
);

CREATE TABLE errors (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    at         REAL NOT NULL,
    code       TEXT NOT NULL,
    message    TEXT NOT NULL,
    capture_id TEXT
);

-- Owned by F17 (reviews.py); created here so F17 needs no migration of its own.
CREATE TABLE reviews (
    review_id  TEXT PRIMARY KEY,
    capture_id TEXT,
    path       TEXT,
    source     TEXT NOT NULL,
    body       TEXT NOT NULL,                            -- review/1 (JSON)
    created_at REAL NOT NULL
);
CREATE INDEX reviews_capture ON reviews(capture_id);
