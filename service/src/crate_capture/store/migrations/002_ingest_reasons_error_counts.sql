-- F6 review fixes (additive only).
-- captures.ingest_reasons: system reason codes decided at ingest from the meta (ruling A8: SILENT_CAPTURE).
--   Every pipeline (stub, F12) must pass them to the scorer as ScoreContext.system_reasons.
-- errors.count / first_at: repeated codes (ALERT_FAILED) are coalesced into one row.
ALTER TABLE captures ADD COLUMN ingest_reasons TEXT NOT NULL DEFAULT '[]';
ALTER TABLE errors ADD COLUMN count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE errors ADD COLUMN first_at REAL;
