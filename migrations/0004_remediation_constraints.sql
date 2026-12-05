-- STROOM D1 / SQLite Migration 0004: Session Token Revocation & Integrity Constraints
-- Non-destructive migration preserving all existing user, registration, payment, and redemption records.
-- Rebuilds dependent child table payment_transactions cleanly around event_registrations rebuild so
-- ON DELETE RESTRICT foreign keys remain enforced without requiring PRAGMA foreign_keys = OFF on D1.

ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS payment_transactions_staging (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  event_id TEXT,
  registration_id TEXT,
  reference_type TEXT NOT NULL DEFAULT 'event_registration',
  reference_id TEXT,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  provider TEXT NOT NULL DEFAULT 'manual_desk',
  status TEXT NOT NULL DEFAULT 'Pending',
  refund_amount REAL DEFAULT 0,
  refund_reason TEXT,
  refunded_by TEXT,
  refunded_at TEXT,
  created_at TEXT NOT NULL
);

INSERT INTO payment_transactions_staging (id, user_id, event_id, registration_id, reference_type, reference_id, amount, currency, provider, status, refund_amount, refund_reason, refunded_by, refunded_at, created_at)
SELECT id, user_id, event_id, registration_id, reference_type, reference_id, amount, currency, provider, status, refund_amount, refund_reason, refunded_by, refunded_at, created_at
FROM payment_transactions;

DROP TABLE payment_transactions;

CREATE TABLE IF NOT EXISTS event_registrations_v2 (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pass_code TEXT UNIQUE NOT NULL,
  qr_token TEXT UNIQUE NOT NULL,
  seat_tier TEXT NOT NULL DEFAULT 'Table Seat',
  role_type TEXT NOT NULL DEFAULT 'Bidder',
  checkin_status TEXT NOT NULL DEFAULT 'confirmed',
  checked_in_at TEXT,
  checked_in_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO event_registrations_v2 (id, event_id, user_id, pass_code, qr_token, seat_tier, role_type, checkin_status, checked_in_at, checked_in_by, created_at)
SELECT id, event_id, user_id, pass_code, qr_token, seat_tier, role_type, checkin_status, checked_in_at, checked_in_by, created_at
FROM event_registrations;

DROP TABLE event_registrations;
ALTER TABLE event_registrations_v2 RENAME TO event_registrations;

CREATE INDEX IF NOT EXISTS idx_registrations_event ON event_registrations(event_id);
CREATE INDEX IF NOT EXISTS idx_registrations_pass ON event_registrations(pass_code);
CREATE INDEX IF NOT EXISTS idx_registrations_user ON event_registrations(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_reg_active_unique
  ON event_registrations(event_id, user_id)
  WHERE checkin_status != 'cancelled';

CREATE TABLE IF NOT EXISTS "payment_transactions" (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  event_id TEXT REFERENCES events(id) ON DELETE RESTRICT,
  registration_id TEXT REFERENCES event_registrations(id) ON DELETE RESTRICT,
  reference_type TEXT NOT NULL DEFAULT 'event_registration',
  reference_id TEXT,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  provider TEXT NOT NULL DEFAULT 'manual_desk',
  status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending', 'Successful', 'Failed', 'Refunded', 'Partially Refunded')),
  refund_amount REAL DEFAULT 0,
  refund_reason TEXT,
  refunded_by TEXT REFERENCES users(id),
  refunded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO payment_transactions (id, user_id, event_id, registration_id, reference_type, reference_id, amount, currency, provider, status, refund_amount, refund_reason, refunded_by, refunded_at, created_at)
SELECT id, user_id, event_id, registration_id, reference_type, reference_id, amount, currency, provider, status, refund_amount, refund_reason, refunded_by, refunded_at, created_at
FROM payment_transactions_staging;

DROP TABLE payment_transactions_staging;
CREATE INDEX IF NOT EXISTS idx_payments_user_event ON payment_transactions(user_id, event_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_pass
  ON coupon_redemptions(coupon_id, pass_code)
  WHERE pass_code IS NOT NULL;
