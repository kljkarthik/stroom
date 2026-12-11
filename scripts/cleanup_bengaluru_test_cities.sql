-- ============================================================================
-- STROOM Phase A — Historical Test City Cleanup SQL (DO NOT RUN WITHOUT APPROVAL)
-- Target: Neon PostgreSQL `neondb` (`cities` table ONLY)
-- Prerequisite: Create a fresh Neon recovery branch before executing.
-- ============================================================================

-- 1. PRE-FLIGHT VERIFICATION (Run read-only first; must return 0 across all counts)
SELECT
  c.id,
  c.name,
  (SELECT COUNT(*) FROM events e WHERE e.city_id = c.id) AS events_fk_count,
  (SELECT COUNT(*) FROM venues v WHERE v.city_id = c.id) AS venues_fk_count,
  (SELECT COUNT(*) FROM communities comm WHERE comm.city_id = c.id) AS communities_fk_count
FROM cities c
WHERE c.id IN (
  'city_bengalur_152',
  'city_bengalur_254',
  'city_bengalur_312',
  'city_bengalur_322',
  'city_bengalur_350',
  'city_bengalur_439',
  'city_bengalur_618',
  'city_bengalur_700',
  'city_bengalur_912',
  'city_bengalur_931'
)
ORDER BY c.id;

-- 2. TRANSACTIONAL CLEANUP (Authorized execution only)
BEGIN;

DELETE FROM cities
WHERE id IN (
  'city_bengalur_152',
  'city_bengalur_254',
  'city_bengalur_312',
  'city_bengalur_322',
  'city_bengalur_350',
  'city_bengalur_439',
  'city_bengalur_618',
  'city_bengalur_700',
  'city_bengalur_912',
  'city_bengalur_931'
)
  AND name LIKE 'Bengaluru Test %'
  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.city_id = cities.id)
  AND NOT EXISTS (SELECT 1 FROM venues v WHERE v.city_id = cities.id)
  AND NOT EXISTS (SELECT 1 FROM communities comm WHERE comm.city_id = cities.id);

-- Expected: DELETE 10; remaining active launch cities untouched (Hyderabad, Pune, Bangalore, Mumbai)
SELECT id, name, state, is_active FROM cities ORDER BY id;

COMMIT;

-- 3. REVERSIBLE ROLLBACK SQL (If restoration of these 10 rows is ever required)
BEGIN;

INSERT INTO cities (id, name, state, is_active, launch_order, tagline)
VALUES
  ('city_bengalur_152', 'Bengaluru Test 9148', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_254', 'Bengaluru Test 7251', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_312', 'Bengaluru Test 3310', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_322', 'Bengaluru Test 5320', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_350', 'Bengaluru Test 1347', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_439', 'Bengaluru Test 8437', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_618', 'Bengaluru Test 2615', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_700', 'Bengaluru Test 1698', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_912', 'Bengaluru Test 8910', 'Karnataka', 1, 1, NULL),
  ('city_bengalur_931', 'Bengaluru Test 8928', 'Karnataka', 1, 1, NULL)
ON CONFLICT (id) DO NOTHING;

COMMIT;
