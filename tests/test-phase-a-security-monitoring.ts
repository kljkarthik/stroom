import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { createJsonPayloadLimit, globalErrorHandler } from '../server/middleware/security';
import { enforceCollectionLimit } from '../server/services/securityService';
import { sanitizeServerSentryEvent, sanitizeServerSentryBreadcrumb } from '../server/services/monitoringService';
import { sanitizeClientSentryEvent, sanitizeClientSentryBreadcrumb, sanitizeClientUrl } from '../src/lib/sentry';

const require = createRequire(import.meta.url);
const { encryptBackupBuffer, decryptBackupBuffer } = require('../scripts/lib/backupCrypto.cjs');
const {
  computeTopologicalTableOrder,
  validatePgLogicalArchiveV2,
  computeTableRowsHash,
  diagnoseTableRowHashMismatch,
  normalizePgColumnArray,
  stripPublicSchemaPrefix,
  restorePostgresArchiveAtomically,
  ARCHIVE_FORMAT_V2,
} = require('../scripts/lib/pgSchemaRestore.cjs');

async function runPhaseATests() {
  console.log('Running Phase A security, validation, monitoring & encryption tests...');

  // 1. Zod v4 compatibility + bounded collection checks (superRefine readable message)
  const proposalImagesSchema = z
    .unknown()
    .optional()
    .superRefine((val, ctx) => {
      if (val === undefined || val === null) return;
      if (Array.isArray(val) && val.length > 20) {
        ctx.addIssue({ code: 'custom', message: 'Maximum 20 additional images allowed.' });
      }
    });
  assert.equal(proposalImagesSchema.safeParse(['https://res.cloudinary.com/demo/image/upload/a.jpg']).success, true);
  const overLimitRes = proposalImagesSchema.safeParse(new Array(21).fill('https://res.cloudinary.com/demo/a.jpg'));
  assert.equal(overLimitRes.success, false);
  if (!overLimitRes.success) {
    assert.equal(overLimitRes.error.issues[0]?.message, 'Maximum 20 additional images allowed.');
  }

  const authCheckSchema = z.object({
    email: z.string().email('Invalid email address').max(180),
    password: z.string().min(6).max(128),
  });
  assert.equal(authCheckSchema.safeParse({ email: 'member@strangersroom.in', password: 'password123' }).success, true);
  assert.equal(authCheckSchema.safeParse({ email: 'not-an-email', password: 'password123' }).success, false);

  // 2. Collection bounds helper
  const okItems = enforceCollectionLimit(['a', 'b'], 'Tags', 50);
  assert.equal(okItems.valid, true);
  const tooMany = enforceCollectionLimit(new Array(51).fill('x'), 'Tags', 50);
  assert.equal(tooMany.valid, false);
  assert.match((tooMany as { valid: false; error: string }).error, /exceeds maximum/i);

  // 3. Request JSON payload size guard (returns 413 cleanly)
  const limitMw = createJsonPayloadLimit(1024, 'Auth');
  let passedNext = false;
  const mockResOk: any = { status: () => mockResOk, json: () => mockResOk };
  limitMw({ headers: {}, body: { email: 'a@b.com' } } as any, mockResOk, () => {
    passedNext = true;
  });
  assert.equal(passedNext, true);

  let statusCaptured = 0;
  let nextCalledOnOversize = false;
  const mockResOversize: any = {
    status: (code: number) => {
      statusCaptured = code;
      return mockResOversize;
    },
    json: () => mockResOversize,
  };
  limitMw({ headers: { 'content-length': '2048' }, body: { blob: 'x'.repeat(2048) } } as any, mockResOversize, () => {
    nextCalledOnOversize = true;
  });
  assert.equal(statusCaptured, 413);
  assert.equal(nextCalledOnOversize, false);

  // 3b. Malformed JSON error logging never exposes raw body, credentials, PII, or stack traces
  const capturedLogs: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: any[]) => {
    capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    const syntaxErr: any = new SyntaxError('Unexpected token in JSON');
    syntaxErr.body = '{"email":"leak@strangersroom.in","password":"SuperSecretPassword123"';
    let malStatus = 0;
    let malBody: any = null;
    const mockMalRes: any = {
      status: (code: number) => {
        malStatus = code;
        return mockMalRes;
      },
      json: (payload: any) => {
        malBody = payload;
        return mockMalRes;
      },
    };
    globalErrorHandler(syntaxErr, { method: 'POST', path: '/api/auth/login' } as any, mockMalRes, () => {});
    assert.equal(malStatus, 400);
    assert.equal(malBody?.error, 'Malformed JSON request body.');
    const combinedLogs = capturedLogs.join('\n');
    assert.equal(combinedLogs.includes('SuperSecretPassword123'), false);
    assert.equal(combinedLogs.includes('leak@strangersroom.in'), false);
    assert.equal(combinedLogs.includes('SyntaxError'), false);
  } finally {
    console.error = origConsoleError;
  }

  // 4. Backend Sentry scrubbing (never transmits PII, tokens, cookies, passwords, emails, or phones)
  const dirtyServerEvent = sanitizeServerSentryEvent({
    user: { id: 'usr_123', email: 'secret@example.com', ip_address: '1.2.3.4' },
    message: 'Auth failed for superadmin@strangersroom.in token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig12345 phone +91 98765 43210',
    request: {
      method: 'POST',
      url: 'https://stroom-backend.onrender.com/api/auth/login?token=abc&email=user@test.com',
      query_string: 'token=secret123&email=user@test.com&page=1',
      headers: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sig',
        cookie: 'session=secret',
        'user-agent': 'test-runner',
      },
      cookies: { session: 'secret' },
      data: { password: 'myPassword123!' },
    },
    extra: {
      password: 'plain',
      jwt: 'secret-jwt',
      nested: { contact_phone: '+91-9988776655', safeCount: 5 },
    },
  });

  const serializedServer = JSON.stringify(dirtyServerEvent);
  assert.equal('user' in dirtyServerEvent, false);
  assert.equal('cookies' in dirtyServerEvent.request, false);
  assert.equal('data' in dirtyServerEvent.request, false);
  assert.equal(serializedServer.includes('secret@example.com'), false);
  assert.equal(serializedServer.includes('superadmin@strangersroom.in'), false);
  assert.equal(serializedServer.includes('myPassword123!'), false);
  assert.equal(serializedServer.includes('98765'), false);
  assert.equal(serializedServer.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(dirtyServerEvent.request.headers.authorization, '[redacted]');
  assert.equal(dirtyServerEvent.request.headers.cookie, '[redacted]');
  assert.equal(dirtyServerEvent.extra.password, '[redacted]');
  assert.equal(dirtyServerEvent.extra.nested.safeCount, 5);

  const dirtyServerCrumb = sanitizeServerSentryBreadcrumb({
    message: 'Check user@test.com',
    data: { token: 'abc', note: 'Call +91 9876543210' },
  });
  assert.equal(JSON.stringify(dirtyServerCrumb).includes('user@test.com'), false);
  assert.equal(dirtyServerCrumb.data.token, '[redacted]');

  // 5. Frontend Sentry scrubbing + zero input/console breadcrumb leakage
  assert.equal(sanitizeClientUrl('https://strangersroom.in/participant?token=xyz#member=STR-1'), 'https://strangersroom.in/participant');
  assert.equal(sanitizeClientSentryBreadcrumb({ category: 'ui.input', message: 'typed password' }), null);
  assert.equal(sanitizeClientSentryBreadcrumb({ category: 'console', message: 'sensitive log' }), null);

  const dirtyClientEvent = sanitizeClientSentryEvent({
    user: { id: 'usr_1', email: 'member@strangersroom.in' },
    request: { url: 'https://strangersroom.in/discover?email=test@example.com#member=123' },
    exception: { values: [{ value: 'Failed for member@strangersroom.in' }] },
    extra: { token: 'secret', count: 3 },
  });
  const serializedClient = JSON.stringify(dirtyClientEvent);
  assert.equal('user' in dirtyClientEvent, false);
  assert.equal(serializedClient.includes('member@strangersroom.in'), false);
  assert.equal(serializedClient.includes('#member=123'), false);
  assert.equal(dirtyClientEvent.request.url, 'https://strangersroom.in/discover');
  assert.equal(dirtyClientEvent.extra.token, '[redacted]');

  // 6. Encrypted backup AES-256-GCM round-trip + tamper rejection
  const passphrase = 'stroom_phase_a_test_encryption_key_32chars';
  const sample = Buffer.from(JSON.stringify({ ok: true, count: 42 }), 'utf8');
  const enc = encryptBackupBuffer(sample, passphrase);
  const dec = decryptBackupBuffer(enc.encryptedBuffer, passphrase, enc.plaintextSha256);
  assert.equal(dec.plainBuffer.toString('utf8'), sample.toString('utf8'));

  const corrupted = Buffer.from(enc.encryptedBuffer);
  corrupted[corrupted.length - 1] ^= 0x01;
  assert.throws(() => decryptBackupBuffer(corrupted, passphrase, enc.plaintextSha256));

  // 7. Topological FK graph puts quizzes before quiz_versions and handles circular edges safely
  const topoOut = computeTopologicalTableOrder(
    ['quiz_versions', 'options', 'questions', 'quizzes', 'response_options', 'responses'],
    [
      { table_name: 'quiz_versions', referenced_table: 'quizzes' },
      { table_name: 'questions', referenced_table: 'quiz_versions' },
      { table_name: 'options', referenced_table: 'questions' },
      { table_name: 'responses', referenced_table: 'questions' },
      { table_name: 'response_options', referenced_table: 'responses' },
      { table_name: 'response_options', referenced_table: 'options' },
    ]
  );
  assert.equal(topoOut.hasCycles, false);
  assert.ok(topoOut.order.indexOf('quizzes') < topoOut.order.indexOf('quiz_versions'));
  assert.ok(topoOut.order.indexOf('quiz_versions') < topoOut.order.indexOf('questions'));
  assert.ok(topoOut.order.indexOf('questions') < topoOut.order.indexOf('options'));
  assert.ok(topoOut.order.indexOf('responses') < topoOut.order.indexOf('response_options'));

  const cyclicTopo = computeTopologicalTableOrder(
    ['table_b', 'table_a'],
    [
      { table_name: 'table_a', referenced_table: 'table_b' },
      { table_name: 'table_b', referenced_table: 'table_a' },
    ]
  );
  assert.equal(cyclicTopo.hasCycles, true);
  assert.equal(cyclicTopo.order.length, 2);

  // 8. Reject incompatible or incomplete backup archives explicitly
  assert.throws(() => validatePgLogicalArchiveV2({ format: 'stroom-pg-logical-v1', tableCount: 0, totalRows: 0 }));
  assert.throws(() =>
    validatePgLogicalArchiveV2({
      format: ARCHIVE_FORMAT_V2,
      tableCount: 1,
      totalRows: 1,
      schema: { tableNames: ['cities'], tables: { cities: { columns: [{ column_name: 'id', udt_name: 'text' }] } } },
      tables: { cities: { rowCount: 2, rows: [{ id: 'c1' }] } },
    })
  );

  // 9. PostgreSQL OID 1003 name[] parsing & response_options composite-PK tie ordering invariance
  assert.deepEqual(normalizePgColumnArray('{response_id,option_id}'), ['response_id', 'option_id']);
  assert.deepEqual(normalizePgColumnArray(['response_id', 'option_id']), ['response_id', 'option_id']);
  assert.deepEqual(normalizePgColumnArray('{"col one","col""two"}'), ['col one', 'col"two']);

  const roCols = [
    { column_name: 'response_id', udt_name: 'text', formatted_type: 'text' },
    { column_name: 'option_id', udt_name: 'text', formatted_type: 'text' },
  ];
  const roOrderA = [
    { response_id: 'resp_001', option_id: 'opt_b' },
    { response_id: 'resp_001', option_id: 'opt_a' },
    { response_id: 'resp_002', option_id: 'opt_c' },
  ];
  const roOrderB = [
    { response_id: 'resp_002', option_id: 'opt_c' },
    { response_id: 'resp_001', option_id: 'opt_a' },
    { response_id: 'resp_001', option_id: 'opt_b' },
  ];
  assert.equal(
    computeTableRowsHash(roOrderA, roCols),
    computeTableRowsHash(roOrderB, roCols),
    'response_options row hash must be identical regardless of database retrieval ordering'
  );

  // 10. Keyless tables preserve duplicate multiplicity and stay order-invariant
  const keylessCols = [
    { column_name: 'tag', udt_name: 'text', formatted_type: 'text' },
    { column_name: 'qty', udt_name: 'int4', formatted_type: 'integer' },
  ];
  const twoDupes = [
    { tag: 'x', qty: 1 },
    { tag: 'x', qty: 1 },
    { tag: 'y', qty: 2 },
  ];
  const twoDupesShuffled = [
    { tag: 'y', qty: 2 },
    { tag: 'x', qty: 1 },
    { tag: 'x', qty: 1 },
  ];
  const threeDupes = [
    { tag: 'x', qty: 1 },
    { tag: 'x', qty: 1 },
    { tag: 'x', qty: 1 },
  ];
  assert.equal(computeTableRowsHash(twoDupes, keylessCols), computeTableRowsHash(twoDupesShuffled, keylessCols));
  assert.notEqual(computeTableRowsHash(twoDupes, keylessCols), computeTableRowsHash(threeDupes, keylessCols));

  // 11. Type-aware canonical serialization: NUMERIC, TIMESTAMPTZ/TIMESTAMP, DATE, JSON/JSONB null vs SQL NULL, BIGINT, FLOAT8, Unicode, BYTEA
  const richCols = [
    { column_name: 'num', udt_name: 'numeric', formatted_type: 'numeric(38,10)' },
    { column_name: 'ts', udt_name: 'timestamptz', formatted_type: 'timestamp with time zone' },
    { column_name: 'dt', udt_name: 'date', formatted_type: 'date' },
    { column_name: 'jb', udt_name: 'jsonb', formatted_type: 'jsonb' },
    { column_name: 'bi', udt_name: 'int8', formatted_type: 'bigint' },
    { column_name: 'fl', udt_name: 'float8', formatted_type: 'double precision' },
    { column_name: 'txt', udt_name: 'text', formatted_type: 'text' },
    { column_name: 'raw', udt_name: 'bytea', formatted_type: 'bytea' },
  ];
  const richA = [
    {
      num: '12345678901234567890.1234500',
      ts: '2026-12-11 06:47:24.123456+00',
      dt: '2026-12-11',
      jb: { __stroom_type: 'json', text: '{"b":2,"a":1}' },
      bi: { __stroom_type: 'bigint', value: '9007199254740995' },
      fl: { __stroom_type: 'float_special', value: 'NaN' },
      txt: 'Café 🌟',
      raw: { __stroom_type: 'bytea', b64: Buffer.from([1, 2, 3]).toString('base64') },
    },
  ];
  const richB = [
    {
      num: '12345678901234567890.12345',
      ts: '2026-12-11 12:17:24.123456+05:30',
      dt: '2026-12-11',
      jb: { __stroom_type: 'json', text: '{ "a": 1, "b": 2 }' },
      bi: { __stroom_type: 'bigint', value: '9007199254740995' },
      fl: { __stroom_type: 'float_special', value: 'NaN' },
      txt: 'Café 🌟',
      raw: { __stroom_type: 'bytea', b64: Buffer.from([1, 2, 3]).toString('base64') },
    },
  ];
  assert.equal(computeTableRowsHash(richA, richCols), computeTableRowsHash(richB, richCols));

  // JSON 'null'::jsonb must remain distinct from SQL NULL
  const jsonNullRow = [{ jb: { __stroom_type: 'json', text: 'null' } }];
  const sqlNullRow = [{ jb: null }];
  assert.notEqual(
    computeTableRowsHash(jsonNullRow, [{ column_name: 'jb', udt_name: 'jsonb', formatted_type: 'jsonb' }]),
    computeTableRowsHash(sqlNullRow, [{ column_name: 'jb', udt_name: 'jsonb', formatted_type: 'jsonb' }])
  );

  // Genuine 1-cell change produces mismatch + privacy-safe column-only diagnostic (zero PII)
  const mutatedRow = [{ ...roOrderA[0], option_id: 'opt_secret_pii_value' }, roOrderA[1], roOrderA[2]];
  assert.notEqual(computeTableRowsHash(roOrderA, roCols), computeTableRowsHash(mutatedRow, roCols));
  const diag = diagnoseTableRowHashMismatch(roOrderA, mutatedRow, roCols);
  assert.equal(diag.differingColumns.length, 1);
  assert.equal(diag.differingColumns[0]?.column_name, 'option_id');
  assert.equal(JSON.stringify(diag).includes('opt_secret_pii_value'), false);

  // 12. stripPublicSchemaPrefix preserves HTTPS URL string literals while rewriting DDL & nextval('public.seq'::regclass)
  assert.equal(
    stripPublicSchemaPrefix(`CHECK (url <> 'https://public.example.com') REFERENCES "public"."cities"(id)`),
    `CHECK (url <> 'https://public.example.com') REFERENCES "cities"(id)`
  );
  assert.equal(stripPublicSchemaPrefix(`nextval('public.drill_seq'::regclass)`), `nextval('drill_seq'::regclass)`);

  // 13. Simulated genuine corruption during restore triggers ROLLBACK and ROW_HASH_MISMATCH
  const mockCols = [{ column_name: 'id', udt_name: 'text', formatted_type: 'text', not_null: true, ordinal_position: 1 }];
  const fakeArchive = {
    format: ARCHIVE_FORMAT_V2,
    tableCount: 1,
    totalRows: 1,
    schema: {
      tableNames: ['items'],
      tables: {
        items: { columns: mockCols, constraints: [{ constraint_type: 'p', constraint_name: 'items_pkey', definition: 'PRIMARY KEY (id)', key_columns: ['id'] }], indexes: [], primaryKeyColumns: ['id'] },
      },
      foreignKeys: [],
      sequences: [],
    },
    tables: {
      items: { rowCount: 1, rowsSha256: computeTableRowsHash([{ id: 'row_1' }], mockCols), rows: [{ id: 'row_1' }] },
    },
  };
  let rollbackCalled = false;
  const corruptExecutor = {
    async query(arg) {
      const sqlText = typeof arg === 'string' ? arg : arg.text;
      if (sqlText === 'ROLLBACK') {
        rollbackCalled = true;
        return { rows: [] };
      }
      if (sqlText.startsWith('SELECT table_name FROM information_schema.tables')) {
        return { rows: [{ table_name: 'items' }] };
      }
      if (sqlText.startsWith('SELECT * FROM "items"')) {
        return { rows: [{ id: 'corrupted_row_1' }] };
      }
      return { rows: [] };
    },
  };
  await assert.rejects(
    () => restorePostgresArchiveAtomically(corruptExecutor, fakeArchive),
    /ROW_HASH_MISMATCH/
  );
  assert.equal(rollbackCalled, true, 'Parity failure must rollback transaction cleanly');

  console.log('Phase A security, validation, monitoring & encryption tests PASSED!');
}

runPhaseATests().catch((err) => {
  console.error('Phase A test failed:', err);
  process.exit(1);
});
