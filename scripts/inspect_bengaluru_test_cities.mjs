/**
 * Read-only inspection of historical "Bengaluru Test *" city rows on Neon PostgreSQL.
 * Enforces sslmode=verify-full, executes inside a READ ONLY transaction, and exposes zero PII.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { enforceVerifyFullPgConfig, assertActiveClientTls } = require('./lib/pgTls.cjs');
const { Client } = pg;

async function main() {
  const outJsonArg = process.argv.find((a) => a.startsWith('--out-json='))?.slice('--out-json='.length) || process.env.OUT_JSON_PATH;
  const connectionString = process.env.TARGET_DATABASE_URL || process.env.DATABASE_URL || process.argv.find((a, i) => i >= 2 && !a.startsWith('--'));
  if (!connectionString) {
    console.error('Usage: TARGET_DATABASE_URL=<postgres_url> node scripts/inspect_bengaluru_test_cities.mjs [--out-json=path]');
    process.exit(1);
  }

  const tlsResolved = enforceVerifyFullPgConfig(connectionString, { allowLocalInsecure: false });
  const client = new Client(tlsResolved.pgConfig);

  try {
    await client.connect();
    const tlsInfo = assertActiveClientTls(client, tlsResolved.host);
    await client.query('BEGIN TRANSACTION READ ONLY');

    const totalCitiesRes = await client.query('SELECT COUNT(*)::int AS total FROM cities');
    const candidatesRes = await client.query(`
      SELECT id, name, state, is_active, launch_order, tagline, description, image_url, is_featured, created_at
      FROM cities
      WHERE name LIKE 'Bengaluru Test %' OR id LIKE 'city_bengalur_%'
      ORDER BY id
    `);

    const ids = candidatesRes.rows.map((r) => r.id);
    const fkSummary = [];

    for (const row of candidatesRes.rows) {
      const [events, venues, communities] = await Promise.all([
        client.query('SELECT COUNT(*)::int AS c FROM events WHERE city_id = $1', [row.id]),
        client.query('SELECT COUNT(*)::int AS c FROM venues WHERE city_id = $1', [row.id]),
        client.query('SELECT COUNT(*)::int AS c FROM communities WHERE city_id = $1', [row.id]),
      ]);
      fkSummary.push({
        id: row.id,
        name: row.name,
        state: row.state,
        is_active: row.is_active,
        eventsCount: events.rows[0].c,
        venuesCount: venues.rows[0].c,
        communitiesCount: communities.rows[0].c,
      });
    }

    const [usersRef, partnersRef, proposalsRef, submissionsRef] = await Promise.all([
      client.query("SELECT COUNT(*)::int AS c FROM users WHERE LOWER(COALESCE(city, '')) LIKE 'bengaluru test%'"),
      client.query("SELECT COUNT(*)::int AS c FROM partner_accounts WHERE LOWER(COALESCE(city, '')) LIKE 'bengaluru test%'"),
      client.query("SELECT COUNT(*)::int AS c FROM partner_proposals WHERE LOWER(COALESCE(city, '')) LIKE 'bengaluru test%'"),
      client.query("SELECT COUNT(*)::int AS c FROM event_submissions WHERE LOWER(COALESCE(city, '')) LIKE 'bengaluru test%'"),
    ]);

    await client.query('COMMIT');

    const safeToDelete =
      fkSummary.every((x) => x.eventsCount === 0 && x.venuesCount === 0 && x.communitiesCount === 0) &&
      usersRef.rows[0].c === 0 &&
      partnersRef.rows[0].c === 0 &&
      proposalsRef.rows[0].c === 0 &&
      submissionsRef.rows[0].c === 0;

    const reportPayload = {
      ok: true,
      timestamp: new Date().toISOString(),
      sslMode: tlsResolved.sslMode,
      host: tlsResolved.host,
      tlsActive: tlsInfo.authorized,
      tlsProtocol: tlsInfo.protocol,
      totalCities: totalCitiesRes.rows[0].total,
      candidateCount: ids.length,
      safeToDelete,
      textReferenceCounts: {
        users: usersRef.rows[0].c,
        partner_accounts: partnersRef.rows[0].c,
        partner_proposals: proposalsRef.rows[0].c,
        event_submissions: submissionsRef.rows[0].c,
      },
      candidates: fkSummary,
    };
    const serializedReport = JSON.stringify(reportPayload, null, 2);
    if (outJsonArg) {
      fs.writeFileSync(outJsonArg, serializedReport, 'utf8');
    }
    console.log(serializedReport);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[Inspection Failed]', err.message);
  process.exit(1);
});
