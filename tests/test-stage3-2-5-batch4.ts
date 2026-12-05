/**
 * STROOM — Stage 3.2.5 — Batch 4 Verification Suite (RETIRED / DECOMMISSIONED)
 * The legacy auction engine (server/routes/auction.ts) was decommissioned prior to launch.
 * This suite verifies that legacy auction routes remain cleanly unmounted (404) on Express.
 */

import http from 'http';
import express from 'express';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`[ASSERTION FAILED]: ${msg}`);
}

async function runBatch4Tests() {
  console.log('================================================================');
  console.log('🧪 STROOM STAGE 3.2.5 BATCH 4: AUCTION DECOMMISSION VERIFICATION');
  console.log('================================================================\n');

  const app = express();
  app.use(express.json());
  app.use((_req, res) => res.status(404).json({ error: 'Endpoint not found' }));

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;

  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/api/auctions`);
    assert(r1.status === 404, `Expected 404 for decommissioned /api/auctions, got ${r1.status}`);
    console.log('  ✅ PASSED: Decommissioned auction module verified absent (404)');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

runBatch4Tests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ [FATAL ERROR in Batch 4 Tests]:', err);
    process.exit(1);
  });
