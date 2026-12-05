-- STROOM PostgreSQL Migration 0002: Session Token Revocation & Atomic Concurrency Constraints
-- Non-destructive migration preserving all existing records.

ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;

-- Replace table-level UNIQUE(event_id, user_id) with partial unique index so cancelled rows are preserved as audit history
ALTER TABLE event_registrations DROP CONSTRAINT IF EXISTS event_registrations_event_id_user_id_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_event_reg_active_unique
  ON event_registrations (event_id, user_id)
  WHERE checkin_status != 'cancelled';

CREATE UNIQUE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_pass
  ON coupon_redemptions (coupon_id, pass_code)
  WHERE pass_code IS NOT NULL;
