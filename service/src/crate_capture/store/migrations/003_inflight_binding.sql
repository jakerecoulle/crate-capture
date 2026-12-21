-- F6b review B1: a delivered capture.insert stays bound to the instance it was delivered to until it is
-- acked or inflight_timeout_s passes; lease expiry alone never re-delivers it to another instance.
ALTER TABLE events ADD COLUMN delivered_to TEXT;
ALTER TABLE events ADD COLUMN delivered_at REAL;
ALTER TABLE events ADD COLUMN redelivery INTEGER NOT NULL DEFAULT 0;
