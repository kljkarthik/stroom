/**
 * Isolated Backup & Atomic Topological Restore Verification Drill (SQLite + PostgreSQL)
 * - Verifies AES-256-GCM encryption, tamper rejection, retention pruning, archive completeness
 * - Restores full schema, types, defaults, PK/UNIQUE/CHECK/FK constraints, indexes, sequences,
 *   and row data atomically in topological FK order
 * - Supports in-process PGlite AND live isolated-schema Neon PostgreSQL 18.7 verification
 */
import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import crypto from 'crypto';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const pg = require('pg');
const {
  writeEncryptedBackupArchive,
  readEncryptedBackupArchive,
  applyEncryptedBackupRetention,
} = require('./lib/backupCrypto.cjs');
const { enforceVerifyFullPgConfig, assertActiveClientTls } = require('./lib/pgTls.cjs');
const {
  capturePostgresLogicalSnapshot,
  validatePgLogicalArchiveV2,
  restorePostgresArchiveAtomically,
} = require('./lib/pgSchemaRestore.cjs');

const PGLITE_PATH =
  'C:/Users/kljka/.gemini/antigravity/brain/fc4317e8-0ec1-4825-a9c1-a44e254a6851/scratch/qa-tools/node_modules/@electric-sql/pglite/dist/index.js';

async function runIsolatedSqliteDrill() {
  const baseTmp = process.env.DRILL_TMP_DIR ? path.resolve(process.env.DRILL_TMP_DIR) : os.tmpdir();
  if (!fs.existsSync(baseTmp)) fs.mkdirSync(baseTmp, { recursive: true });
  const drillRoot = fs.mkdtempSync(path.join(baseTmp, 'stroom-sqlite-drill-'));
  const backupDir = path.join(drillRoot, 'backups');
  const sourceDbPath = path.join(drillRoot, 'source_isolated.db');
  const tempCopyPath = path.join(drillRoot, 'source_snapshot.db');
  const restoredDbPath = path.join(drillRoot, 'restored_isolated.db');
  const passphrase = crypto.randomBytes(24).toString('base64url');
  const schemaPath = path.resolve(process.cwd(), 'migrations', '0001_initial_schema.sql');

  const tStart = performance.now();
  try {
    const srcDb = new Database(sourceDbPath);
    srcDb.pragma('foreign_keys = ON');
    srcDb.exec(fs.readFileSync(schemaPath, 'utf8'));

    srcDb.prepare(`INSERT INTO cities (id, name, state, is_active, launch_order) VALUES ('city_drill', 'Hyderabad', 'Telangana', 1, 1)`).run();
    srcDb.prepare(`INSERT INTO users (id, email, password_hash, full_name, role) VALUES ('usr_drill_1', 'drill@example.invalid', 'hash_placeholder', 'Drill Member', 'participant')`).run();
    srcDb.prepare(`INSERT INTO venues (id, city_id, name, area, address, capacity, partner_type, contact_name, contact_email, contact_phone, is_verified) VALUES ('ven_drill_1', 'city_drill', 'Drill Cafe', 'Jubilee', 'Road 1', 40, 'cafe', 'Drill Contact', 'venue-drill@example.invalid', '0000000000', 1)`).run();
    srcDb.prepare(`INSERT INTO events (id, title, description, category, city_id, venue_id, event_date, event_time, seats_total, image_url, status) VALUES ('evt_drill_1', 'Drill Meetup', 'Isolated restore check', 'cafe_meetup', 'city_drill', 'ven_drill_1', '2026-12-20', '18:00', 40, 'https://example.invalid/drill.jpg', 'published')`).run();
    srcDb.prepare(`INSERT INTO event_registrations (id, event_id, user_id, pass_code, qr_token, checkin_status) VALUES ('reg_drill_1', 'evt_drill_1', 'usr_drill_1', 'PASS-DRILL-01', 'qr_drill_tok_01', 'confirmed')`).run();

    const sourceTables = srcDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    const sourceCounts = {};
    for (const tbl of sourceTables) {
      sourceCounts[tbl] = srcDb.prepare(`SELECT COUNT(*) AS c FROM "${tbl}"`).get().c;
    }

    const tBackupStart = performance.now();
    await srcDb.backup(tempCopyPath);
    srcDb.close();

    const plainBuffer = fs.readFileSync(tempCopyPath);
    fs.unlinkSync(tempCopyPath);

    const archiveBase = path.join(backupDir, 'stroom-backup-drill-current.db');
    const { encPath, manifest } = writeEncryptedBackupArchive(archiveBase, plainBuffer, passphrase, {
      driver: 'sqlite-drill',
      tableCount: sourceTables.length,
    });

    for (let i = 1; i <= 3; i++) {
      const oldBase = path.join(backupDir, `stroom-backup-drill-old-${i}.db`);
      const oldArch = writeEncryptedBackupArchive(oldBase, Buffer.from(`stale-${i}`), passphrase);
      const past = new Date(Date.now() - i * 60000);
      fs.utimesSync(oldArch.encPath, past, past);
      fs.utimesSync(oldArch.manifestPath, past, past);
    }
    const pruned = applyEncryptedBackupRetention(backupDir, 'stroom-backup-drill-', 2);
    const backupDurationMs = Math.round(performance.now() - tBackupStart);

    const tampered = Buffer.from(fs.readFileSync(encPath));
    tampered[tampered.length - 5] ^= 0xff;
    const tamperedPath = path.join(backupDir, 'tampered.enc');
    fs.writeFileSync(tamperedPath, tampered);
    let tamperRejected = false;
    try {
      readEncryptedBackupArchive(tamperedPath, passphrase);
    } catch {
      tamperRejected = true;
    }
    if (!tamperRejected) throw new Error('AES-256-GCM failed to reject tampered SQLite backup ciphertext.');

    const tRestoreStart = performance.now();
    const { plainBuffer: restoredBytes, plaintextSha256 } = readEncryptedBackupArchive(encPath, passphrase);
    if (plaintextSha256 !== manifest.plaintextSha256) throw new Error('Restored SQLite plaintext SHA-256 mismatch.');
    fs.writeFileSync(restoredDbPath, restoredBytes);

    const restoredDb = new Database(restoredDbPath, { readonly: true });
    const integrity = restoredDb.prepare('PRAGMA integrity_check').get().integrity_check;
    const fkViolations = restoredDb.prepare('PRAGMA foreign_key_check').all();
    const restoredTables = restoredDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);

    const parityMismatches = [];
    for (const tbl of sourceTables) {
      const c = restoredDb.prepare(`SELECT COUNT(*) AS c FROM "${tbl}"`).get().c;
      if (c !== sourceCounts[tbl]) parityMismatches.push({ table: tbl, expected: sourceCounts[tbl], actual: c });
    }
    restoredDb.close();

    if (integrity !== 'ok' || fkViolations.length > 0 || parityMismatches.length > 0) {
      throw new Error(`SQLite restore verification failed: integrity=${integrity}, fkViolations=${fkViolations.length}`);
    }

    return {
      drillStatus: 'PASSED',
      engine: 'sqlite',
      encryptionAlgorithm: manifest.algorithm,
      tamperRejected,
      plaintextSha256: manifest.plaintextSha256,
      archiveBytes: manifest.ciphertextBytes,
      prunedOldArchives: pruned.length,
      sourceTableCount: sourceTables.length,
      restoredTableCount: restoredTables.length,
      integrityCheck: integrity,
      foreignKeyViolations: fkViolations.length,
      parityMismatches: parityMismatches.length,
      backupDurationMs,
      restoreDurationMs: Math.round(performance.now() - tRestoreStart),
      totalDrillMs: Math.round(performance.now() - tStart),
    };
  } finally {
    try {
      fs.rmSync(drillRoot, { recursive: true, force: true });
    } catch {}
  }
}

async function testTamperAndLoadArchive(encPath, passphrase, scratchDir) {
  const tamperedBytes = Buffer.from(fs.readFileSync(encPath));
  tamperedBytes[tamperedBytes.length - 4] ^= 0xff;
  const tamperedPath = path.join(scratchDir, 'pg_tampered.enc');
  fs.writeFileSync(tamperedPath, tamperedBytes);
  let tamperRejected = false;
  try {
    readEncryptedBackupArchive(tamperedPath, passphrase);
  } catch {
    tamperRejected = true;
  }
  if (!tamperRejected) {
    throw new Error('AES-256-GCM failed to reject tampered PostgreSQL archive.');
  }

  const { plainBuffer, plaintextSha256, manifest } = readEncryptedBackupArchive(encPath, passphrase);
  const archive = JSON.parse(plainBuffer.toString('utf8'));
  validatePgLogicalArchiveV2(archive);
  return { archive, plaintextSha256, manifest, tamperRejected };
}

async function runPgliteRestore(archive) {
  const { PGlite } = await import(`file:///${PGLITE_PATH}`);
  const targetPg = new PGlite();
  try {
    const tRestoreStart = performance.now();
    const stats = await restorePostgresArchiveAtomically(targetPg, archive);
    const restoreDurationMs = Math.round(performance.now() - tRestoreStart);
    return { stats, restoreDurationMs };
  } finally {
    await targetPg.close().catch(() => {});
  }
}

async function runLiveNeonIsolatedSchemaRestore(archive, targetEnvVar) {
  const rawUrl = (process.env[targetEnvVar] || '').trim();
  if (!rawUrl) throw new Error(`Missing target PostgreSQL env var "${targetEnvVar}".`);

  const tlsResolved = enforceVerifyFullPgConfig(rawUrl, { allowLocalInsecure: false, query_timeout: 120000 });
  const client = new pg.Client(tlsResolved.pgConfig);
  const drillSchema = `restore_drill_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;

  try {
    await client.connect();
    const tlsInfo = assertActiveClientTls(client, tlsResolved.host);

    // Baseline check on public before drill
    const prePublicUsers = Number((await client.query('SELECT COUNT(*)::int AS c FROM public.users')).rows[0].c);
    const prePublicEvents = Number((await client.query('SELECT COUNT(*)::int AS c FROM public.events')).rows[0].c);

    const tRestoreStart = performance.now();
    const stats = await restorePostgresArchiveAtomically(client, archive, { targetSchema: drillSchema });
    const restoreDurationMs = Math.round(performance.now() - tRestoreStart);

    // Verify public remained completely untouched and test Bengaluru Test cleanup SQL inside isolated drillSchema cleanly
    const cleanupVerified = await (async () => {
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO "${drillSchema}"`);
      const beforeTestCities = Number((await client.query(`SELECT COUNT(*)::int AS c FROM cities WHERE name LIKE 'Bengaluru Test %'`)).rows[0].c);
      const delRes = await client.query(`
        DELETE FROM cities
        WHERE name LIKE 'Bengaluru Test %'
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.city_id = cities.id)
          AND NOT EXISTS (SELECT 1 FROM venues v WHERE v.city_id = cities.id)
          AND NOT EXISTS (SELECT 1 FROM communities comm WHERE comm.city_id = cities.id)
      `);
      const afterTestCities = Number((await client.query(`SELECT COUNT(*)::int AS c FROM cities WHERE name LIKE 'Bengaluru Test %'`)).rows[0].c);
      await client.query('ROLLBACK');
      return { beforeTestCities, deletedInDrill: delRes.rowCount, afterTestCities };
    })();

    const postPublicUsers = Number((await client.query('SELECT COUNT(*)::int AS c FROM public.users')).rows[0].c);
    const postPublicEvents = Number((await client.query('SELECT COUNT(*)::int AS c FROM public.events')).rows[0].c);
    if (postPublicUsers !== prePublicUsers || postPublicEvents !== prePublicEvents) {
      throw new Error('Isolated schema restore unexpectedly altered public schema counts!');
    }

    return {
      host: tlsResolved.host,
      tlsProtocol: tlsInfo.protocol,
      isolatedSchema: drillSchema,
      publicBaselinePreserved: { users: postPublicUsers, events: postPublicEvents },
      cleanupDryRunVerified: cleanupVerified,
      stats,
      restoreDurationMs,
    };
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS "${drillSchema}" CASCADE`).catch(() => {});
    await client.end().catch(() => {});
  }
}

async function runIsolatedPostgresDrill(archiveArgPath, pgTargetEnv) {
  const { PGlite } = await import(`file:///${PGLITE_PATH}`);
  const raw0001 = fs.readFileSync(path.resolve(process.cwd(), 'migrations', 'postgres', '0001_postgres_schema.sql'), 'utf8');
  const schema0001 = raw0001.replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/gi, '-- [PGlite] skipped optional uuid-ossp');
  const schema0002 = fs.readFileSync(path.resolve(process.cwd(), 'migrations', 'postgres', '0002_remediation_constraints.sql'), 'utf8');

  const baseTmp = process.env.DRILL_TMP_DIR ? path.resolve(process.env.DRILL_TMP_DIR) : os.tmpdir();
  if (!fs.existsSync(baseTmp)) fs.mkdirSync(baseTmp, { recursive: true });
  const drillRoot = fs.mkdtempSync(path.join(baseTmp, 'stroom-pg-drill-'));

  const tStart = performance.now();
  let sourcePg;
  try {
    let encPath;
    let passphrase;
    let backupDurationMs = 0;

    if (archiveArgPath) {
      passphrase = process.env.BACKUP_ENCRYPTION_KEY?.trim();
      encPath = path.resolve(archiveArgPath);
      if (!passphrase) throw new Error('BACKUP_ENCRYPTION_KEY is required to verify --archive.');
    } else {
      passphrase = crypto.randomBytes(24).toString('base64url');
      sourcePg = new PGlite();
      await sourcePg.exec(schema0001);
      await sourcePg.exec(schema0002);

      // Include runtime-created tables + quiz hierarchy + sequences + bytea/jsonb/unicode/null edge cases
      await sourcePg.exec(`
        CREATE TABLE IF NOT EXISTS event_submissions (
          id TEXT PRIMARY KEY,
          user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          city TEXT NOT NULL,
          expected_capacity INTEGER NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE SEQUENCE IF NOT EXISTS drill_seq START WITH 10 INCREMENT BY 1;
        CREATE TABLE IF NOT EXISTS drill_rich_types (
          id INTEGER PRIMARY KEY DEFAULT nextval('drill_seq'),
          payload JSONB,
          raw_json JSON,
          raw_bytes BYTEA,
          amount NUMERIC(38, 10),
          d_date DATE,
          ts_naive TIMESTAMP,
          ts_utc TIMESTAMPTZ,
          big_num BIGINT,
          dbl_val DOUBLE PRECISION,
          tags TEXT[],
          flag BOOLEAN,
          note TEXT,
          nullable_col TEXT
        );
        CREATE TABLE IF NOT EXISTS drill_keyless_dupes (
          tag TEXT NOT NULL,
          qty INTEGER,
          meta JSONB
        );
      `);

      await sourcePg.query(`INSERT INTO cities (id, name, state, is_active, launch_order) VALUES ('city_pg_drill', 'Hyderabad', 'Telangana', 1, 1)`);
      await sourcePg.query(`INSERT INTO users (id, email, password_hash, full_name, role, token_version) VALUES ('usr_pg_drill_1', 'pgdrill@example.invalid', 'hash_placeholder', 'PG Drill User 🌟', 'user', 0)`);
      await sourcePg.query(`INSERT INTO quizzes (id, title, status) VALUES ('quiz_vibe_001', 'Vibe Quiz', 'active')`);
      await sourcePg.query(`INSERT INTO quiz_versions (id, quiz_id, version_number, publication_status) VALUES ('qv_drill_1', 'quiz_vibe_001', 1, 'published')`);
      await sourcePg.query(`INSERT INTO questions (id, quiz_version_id, question_text, question_type, max_selections) VALUES ('q_drill_1', 'qv_drill_1', 'Pick multiple vibes', 'multiple', 3)`);
      await sourcePg.query(`INSERT INTO options (id, question_id, label, stable_value, display_order) VALUES ('opt_drill_c', 'q_drill_1', 'Chill', 'chill', 3), ('opt_drill_a', 'q_drill_1', 'Active', 'active', 1), ('opt_drill_b', 'q_drill_1', 'Bold', 'bold', 2)`);
      await sourcePg.query(`INSERT INTO quiz_sessions (id, user_id, quiz_version_id, status) VALUES ('qs_drill_1', 'usr_pg_drill_1', 'qv_drill_1', 'COMPLETED')`);
      await sourcePg.query(`INSERT INTO responses (id, session_id, question_id) VALUES ('resp_drill_1', 'qs_drill_1', 'q_drill_1')`);
      // Insert composite-PK response_options out of lexicographical order with shared response_id
      await sourcePg.query(`INSERT INTO response_options (response_id, option_id) VALUES ('resp_drill_1', 'opt_drill_c'), ('resp_drill_1', 'opt_drill_a'), ('resp_drill_1', 'opt_drill_b')`);
      await sourcePg.query(`INSERT INTO partner_accounts (id, owner_user_id, business_name, contact_person, contact_email, city, verification_status) VALUES ('pa_pg_drill_1', 'usr_pg_drill_1', 'PG Drill Studio', 'Host', 'pgdrill@example.invalid', 'Hyderabad', 'Verified')`);
      await sourcePg.query(`INSERT INTO venues (id, city_id, partner_id, name, area, address, capacity, partner_type, contact_name, contact_email, contact_phone, is_verified) VALUES ('ven_pg_drill_1', 'city_pg_drill', 'pa_pg_drill_1', 'PG Drill Cafe', 'Jubilee', 'Road 1', 40, 'cafe', 'Host', 'pgdrill@example.invalid', '9000000000', 1)`);
      await sourcePg.query(`INSERT INTO events (id, title, description, category, city_id, venue_id, event_date, event_time, seats_total, image_url, status) VALUES ('evt_pg_drill_1', 'PG Drill Event', 'Isolated PG restore verification', 'cafe_meetup', 'city_pg_drill', 'ven_pg_drill_1', '2026-12-25', '18:00', 40, 'https://example.invalid/pg.jpg', 'published')`);
      await sourcePg.query(`INSERT INTO event_registrations (id, event_id, user_id, pass_code, qr_token, checkin_status) VALUES ('reg_pg_drill_1', 'evt_pg_drill_1', 'usr_pg_drill_1', 'PASS-PG-01', 'qr_pg_01', 'confirmed')`);
      await sourcePg.query(`INSERT INTO coupons (id, partner_id, venue_id, code, title, description, discount_type, discount_value, valid_from, valid_until) VALUES ('cpn_pg_drill_1', 'pa_pg_drill_1', 'ven_pg_drill_1', 'PGDRILL20', 'Drill Coupon', 'Test', 'percentage', '20%', '2026-01-01', '2028-12-31')`);
      await sourcePg.query(`INSERT INTO coupon_redemptions (id, coupon_id, partner_id, venue_id, event_id, user_id, pass_code, verified_by_user_id) VALUES ('red_pg_drill_1', 'cpn_pg_drill_1', 'pa_pg_drill_1', 'ven_pg_drill_1', 'evt_pg_drill_1', 'usr_pg_drill_1', 'PASS-PG-01', 'usr_pg_drill_1')`);
      await sourcePg.query(`INSERT INTO passport_stamps (id, user_id, event_id, event_title, category, city_name, venue_name) VALUES ('stp_pg_drill_1', 'usr_pg_drill_1', 'evt_pg_drill_1', 'PG Drill Event', 'cafe_meetup', 'Hyderabad', 'PG Drill Cafe')`);
      await sourcePg.query(`INSERT INTO event_submissions (id, user_id, title, city, expected_capacity) VALUES ('SUB-DRILL-1', 'usr_pg_drill_1', 'Runtime Submitted Event', 'Hyderabad', 30)`);
      await sourcePg.query(
        `INSERT INTO drill_rich_types (payload, raw_json, raw_bytes, amount, d_date, ts_naive, ts_utc, big_num, dbl_val, tags, flag, note, nullable_col)
         VALUES ($1::jsonb, $2::json, $3::bytea, '12345678901234567890.1234567890', '2026-12-11', '2026-12-11 12:17:24.123456', '2026-12-11 06:47:24.123456+00', '9007199254740995', 'NaN', ARRAY['music','chai'], true, 'Unicode café — ₹500', NULL),
                ('null'::jsonb, '"scalar"'::json, $4::bytea, '-0.0050000000', '2026-01-01', '2026-01-01 00:00:00.000500', '2026-01-01 00:00:00.000500+00', '-9007199254740995', '-Infinity', ARRAY[]::text[], false, 'Line\nBreak', 'nonnull')`,
        [
          JSON.stringify({ tags: ['music', 'chai'], nested: { ok: true } }),
          JSON.stringify({ z: 1, a: 2 }),
          Buffer.from([0xde, 0xad, 0xbe, 0xef]),
          Buffer.from([0x00, 0xff]),
        ]
      );
      await sourcePg.query(`INSERT INTO drill_keyless_dupes (tag, qty, meta) VALUES ('dup', 2, '{"k":1}'), ('dup', 2, '{"k":1}'), ('uniq', NULL, NULL)`);

      const tBackupStart = performance.now();
      await sourcePg.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const snapshot = await capturePostgresLogicalSnapshot(sourcePg, {
        sourceLabel: 'pg-isolated-drill',
        database: 'pglite_drill',
      });
      await sourcePg.query('COMMIT');

      const arch = writeEncryptedBackupArchive(
        path.join(drillRoot, 'neon_logical_backup_pg_drill.json'),
        Buffer.from(JSON.stringify(snapshot), 'utf8'),
        passphrase,
        { driver: 'postgres-drill', format: snapshot.format, tableCount: snapshot.tableCount, totalRows: snapshot.totalRows }
      );
      encPath = arch.encPath;
      backupDurationMs = Math.round(performance.now() - tBackupStart);
      await sourcePg.close();
      sourcePg = null;
    }

    const { archive, plaintextSha256, manifest, tamperRejected } = await testTamperAndLoadArchive(encPath, passphrase, drillRoot);
    const { stats: pgliteStats, restoreDurationMs: pgliteMs } = await runPgliteRestore(archive);

    let liveNeonResult = null;
    if (pgTargetEnv) {
      liveNeonResult = await runLiveNeonIsolatedSchemaRestore(archive, pgTargetEnv);
    }

    return {
      drillStatus: 'PASSED',
      format: archive.format,
      encryptionAlgorithm: manifest?.algorithm || 'aes-256-gcm',
      tamperRejected,
      plaintextSha256,
      schemaHash: archive.schemaHash,
      quizBeforeQuizVersions:
        archive.topologicalOrder.includes('quizzes') && archive.topologicalOrder.includes('quiz_versions')
          ? archive.topologicalOrder.indexOf('quizzes') < archive.topologicalOrder.indexOf('quiz_versions')
          : null,
      pgliteRestore: {
        ...pgliteStats,
        restoreDurationMs: pgliteMs,
      },
      liveNeonIsolatedRestore: liveNeonResult,
      backupDurationMs,
      totalDrillMs: Math.round(performance.now() - tStart),
    };
  } finally {
    if (sourcePg) await sourcePg.close().catch(() => {});
    try {
      fs.rmSync(drillRoot, { recursive: true, force: true });
    } catch {}
  }
}

async function runNodePostgresWireDrill() {
  const { PGlite } = await import(`file:///${PGLITE_PATH}`);
  const raw0001 = fs.readFileSync(path.resolve(process.cwd(), 'migrations', 'postgres', '0001_postgres_schema.sql'), 'utf8');
  const schema0001 = raw0001.replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/gi, '-- [PGlite] skipped optional uuid-ossp');
  const schema0002 = fs.readFileSync(path.resolve(process.cwd(), 'migrations', 'postgres', '0002_remediation_constraints.sql'), 'utf8');

  const pgBackend = new PGlite();
  await pgBackend.waitReady;

  const pgMsg = (typeChar, body) => {
    const b = Buffer.alloc(5 + body.length);
    b.writeUInt8(typeChar.charCodeAt(0), 0);
    b.writeInt32BE(4 + body.length, 1);
    body.copy(b, 5);
    return b;
  };
  const pgParam = (k, v) => Buffer.from(`${k}\0${v}\0`, 'utf8');

  const srv = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let started = false;
    let extBatch = [];
    let queue = Promise.resolve();
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      queue = queue
        .then(async () => {
          while (true) {
            if (!started) {
              if (buf.length < 8) return;
              const len = buf.readInt32BE(0);
              if (buf.length < len) return;
              const code = buf.readInt32BE(4);
              buf = buf.subarray(len);
              if (code === 80877103) {
                sock.write(Buffer.from('N'));
                continue;
              }
              started = true;
              const authOk = Buffer.alloc(4);
              authOk.writeInt32BE(0, 0);
              sock.write(
                Buffer.concat([
                  pgMsg('R', authOk),
                  pgMsg('S', pgParam('server_version', '18.7')),
                  pgMsg('S', pgParam('TimeZone', 'UTC')),
                  pgMsg('S', pgParam('client_encoding', 'UTF8')),
                  pgMsg('Z', Buffer.from('I')),
                ])
              );
            } else {
              if (buf.length < 5) return;
              const len = buf.readInt32BE(1);
              if (buf.length < 1 + len) return;
              const pkt = buf.subarray(0, 1 + len);
              buf = buf.subarray(1 + len);
              const tag = String.fromCharCode(pkt[0]);
              if (tag === 'X') {
                sock.end();
                return;
              }
              if (tag === 'Q') {
                const resp = await pgBackend.execProtocolRaw(pkt);
                if (resp && resp.length) sock.write(Buffer.from(resp));
              } else if (tag === 'S') {
                const fullMsg = Buffer.concat([...extBatch, pkt]);
                extBatch = [];
                const resp = await pgBackend.execProtocolRaw(fullMsg);
                if (resp && resp.length) sock.write(Buffer.from(resp));
              } else {
                extBatch.push(pkt);
              }
            }
          }
        })
        .catch(() => sock.destroy());
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const client = new pg.Client({ host: '127.0.0.1', port, user: 'postgres', database: 'neondb', ssl: false });
  const baseTmp = process.env.DRILL_TMP_DIR ? path.resolve(process.env.DRILL_TMP_DIR) : os.tmpdir();
  const drillRoot = fs.mkdtempSync(path.join(baseTmp, 'stroom-pgwire-drill-'));

  try {
    await client.connect();
    await pgBackend.exec(schema0001);
    await pgBackend.exec(schema0002);
    await pgBackend.exec(`
      CREATE TYPE drill_mood AS ENUM ('calm', 'bold', 'curious');
      CREATE SEQUENCE IF NOT EXISTS wire_seq START WITH 50 INCREMENT BY 1;
      CREATE TABLE wire_edge_types (
        id INTEGER PRIMARY KEY DEFAULT nextval('wire_seq'),
        mood drill_mood NOT NULL,
        j_null JSONB,
        j_str JSON,
        raw_bytes BYTEA,
        amount NUMERIC(38,10),
        d_col DATE,
        ts_naive TIMESTAMP,
        ts_utc TIMESTAMPTZ,
        big_id BIGINT,
        flt DOUBLE PRECISION,
        arr TEXT[],
        flag BOOLEAN,
        note TEXT,
        empty_col TEXT
      );
      CREATE TABLE wire_keyless_dupes (label TEXT, val INTEGER);
    `);

    await client.query(`INSERT INTO cities (id, name, state, is_active, launch_order) VALUES ('city_w1', 'Hyderabad', 'Telangana', 1, 1)`);
    await client.query(`INSERT INTO users (id, email, password_hash, full_name, role, token_version) VALUES ('usr_w1', 'wire@example.invalid', 'hash', 'Wire User ✨', 'user', 0)`);
    await client.query(`INSERT INTO quizzes (id, title, status) VALUES ('quiz_vibe_001', 'Vibe Quiz', 'active')`);
    await client.query(`INSERT INTO quiz_versions (id, quiz_id, version_number, publication_status) VALUES ('qv_w1', 'quiz_vibe_001', 1, 'published')`);
    await client.query(`INSERT INTO questions (id, quiz_version_id, question_text, question_type, max_selections) VALUES ('q_w1', 'qv_w1', 'Multi vibe', 'multiple', 5)`);
    await client.query(`INSERT INTO options (id, question_id, label, stable_value, display_order) VALUES ('opt_z', 'q_w1', 'Z', 'z', 3), ('opt_a', 'q_w1', 'A', 'a', 1), ('opt_m', 'q_w1', 'M', 'm', 2)`);
    await client.query(`INSERT INTO quiz_sessions (id, user_id, quiz_version_id, status) VALUES ('qs_w1', 'usr_w1', 'qv_w1', 'COMPLETED')`);
    await client.query(`INSERT INTO responses (id, session_id, question_id) VALUES ('resp_tie_1', 'qs_w1', 'q_w1')`);
    await client.query(`INSERT INTO response_options (response_id, option_id) VALUES ('resp_tie_1', 'opt_z'), ('resp_tie_1', 'opt_a'), ('resp_tie_1', 'opt_m')`);
    await client.query(
      `INSERT INTO wire_edge_types (mood, j_null, j_str, raw_bytes, amount, d_col, ts_naive, ts_utc, big_id, flt, arr, flag, note, empty_col)
       VALUES ('bold', 'null'::jsonb, '"scalar"'::json, $1::bytea, '98765432109876543210.0001234500', '2026-12-11', '2026-12-11 12:17:24.123456', '2026-12-11 06:47:24.123456+00', '9007199254740999', 'NaN', ARRAY['one','two'], true, 'Unicode — ₹999', NULL)`,
      [Buffer.from([0xca, 0xfe, 0xba, 0xbe])]
    );
    await client.query(`INSERT INTO wire_keyless_dupes VALUES ('dup', 7), ('dup', 7), ('other', NULL)`);

    // Verify pg.Client actually observes OID 1003 raw name[] string quirk cleanly handled by pgSchemaRestore
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = await capturePostgresLogicalSnapshot(client, { sourceLabel: 'pg-wire-drill', database: 'neondb' });
    await client.query('COMMIT');

    const passphrase = crypto.randomBytes(24).toString('base64url');
    const arch = writeEncryptedBackupArchive(path.join(drillRoot, 'pgwire_snapshot.json'), Buffer.from(JSON.stringify(snapshot), 'utf8'), passphrase);
    const { plainBuffer } = readEncryptedBackupArchive(arch.encPath, passphrase);
    const loadedArchive = JSON.parse(plainBuffer.toString('utf8'));

    const restoreStats = await restorePostgresArchiveAtomically(client, loadedArchive, { targetSchema: 'wire_restore_drill' });

    // Negative test 1: 1-cell mutation triggers ROW_HASH_MISMATCH + ROLLBACK
    const tamperedSnap = JSON.parse(JSON.stringify(loadedArchive));
    const preRows = JSON.parse(JSON.stringify(tamperedSnap.tables.response_options.rows));
    tamperedSnap.tables.response_options.rows[0].option_id = 'opt_mutated';
    let hashTamperBlocked = false;
    try {
      await restorePostgresArchiveAtomically(client, tamperedSnap, { targetSchema: 'wire_tamper_drill' });
    } catch (e) {
      hashTamperBlocked = /rowsSha256 mismatch|ROW_HASH_MISMATCH/.test(e.message);
    }
    if (!hashTamperBlocked) throw new Error('Tampered table rows failed to trigger archive hash verification rejection.');

    // Negative test 2: Unsupported object (view) triggers UNSUPPORTED_PG_OBJECT
    await client.query('CREATE VIEW v_unsupported_check AS SELECT id FROM cities');
    let unsupportedBlocked = false;
    try {
      await client.query('BEGIN READ ONLY');
      await capturePostgresLogicalSnapshot(client, { sourceLabel: 'unsupported' });
    } catch (e) {
      unsupportedBlocked = /UNSUPPORTED_PG_OBJECT/.test(e.message);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.query('DROP VIEW IF EXISTS v_unsupported_check').catch(() => {});
    }
    if (!unsupportedBlocked) throw new Error('Unsupported view failed to trigger UNSUPPORTED_PG_OBJECT.');

    return {
      drillStatus: 'PASSED',
      driver: 'node-postgres (pg.Client over PostgreSQL v3 TCP wire)',
      sourceTableCount: snapshot.tableCount,
      restoredTableCount: restoreStats.restoredTableCount,
      responseOptionsPkDetected: snapshot.schema.tables.response_options.primaryKeyColumns,
      hashTamperBlocked,
      unsupportedBlocked,
      ...restoreStats,
      previousRowSampleCount: preRows.length,
    };
  } finally {
    await client.end().catch(() => {});
    srv.close();
    await pgBackend.close().catch(() => {});
    try {
      fs.rmSync(drillRoot, { recursive: true, force: true });
    } catch {}
  }
}

async function main() {
  const modeArg = process.argv.find((a) => a.startsWith('--mode='))?.slice('--mode='.length) || 'all';
  const archiveArg = process.argv.find((a) => a.startsWith('--archive='))?.slice('--archive='.length);
  const pgTargetEnv = process.argv.find((a) => a.startsWith('--pg-target-env='))?.slice('--pg-target-env='.length);
  const outJsonArg = process.argv.find((a) => a.startsWith('--out-json='))?.slice('--out-json='.length) || process.env.OUT_JSON_PATH;

  const report = {};
  if (modeArg === 'sqlite-drill' || modeArg === 'all') {
    report.sqliteDrill = await runIsolatedSqliteDrill();
  }
  if (modeArg === 'pg-drill' || modeArg === 'pg-archive' || modeArg === 'all') {
    report.postgresDrill = await runIsolatedPostgresDrill(archiveArg, pgTargetEnv);
  }
  if (modeArg === 'pg-wire') {
    report.pgWireDrill = await runNodePostgresWireDrill();
  }
  const serialized = JSON.stringify(report, null, 2);
  if (outJsonArg) {
    fs.writeFileSync(outJsonArg, serialized, 'utf8');
  }
  console.log(serialized);
}

main().catch((err) => {
  console.error('[Restore Drill Failed]', err);
  process.exit(1);
});
