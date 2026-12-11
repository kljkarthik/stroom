const crypto = require('crypto');
const path = require('path');

let cachedPgTypes = null;
function getPgTypes() {
  if (cachedPgTypes !== null) return cachedPgTypes;
  try {
    cachedPgTypes = require('pg-types');
    return cachedPgTypes;
  } catch {
    try {
      const pgPath = require.resolve('pg', { paths: [__dirname, process.cwd()] });
      const resolved = require.resolve('pg-types', { paths: [path.dirname(pgPath), process.cwd()] });
      cachedPgTypes = require(resolved);
      return cachedPgTypes;
    } catch {
      cachedPgTypes = undefined;
      return undefined;
    }
  }
}

const ARCHIVE_FORMAT_V2 = 'stroom-pg-logical-v2';

// PostgreSQL OIDs read as exact raw wire text so pg/PGlite never truncate microseconds,
// apply host local-timezone shifts on DATE/TIMESTAMP, or collapse JSON 'null' into SQL NULL.
const RAW_PASSTHROUGH_OIDS = new Set([
  20,    // int8 / bigint
  114,   // json
  700,   // float4
  701,   // float8
  1003,  // name[]
  1082,  // date
  1083,  // time
  1114,  // timestamp without time zone
  1184,  // timestamptz
  1186,  // interval
  1266,  // timetz
  1700,  // numeric / decimal
  3802,  // jsonb
]);

const RAW_PGLITE_PARSERS = Object.fromEntries(
  Array.from(RAW_PASSTHROUGH_OIDS).map((oid) => [oid, (val) => (val === null || val === undefined ? null : String(val))])
);

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

/**
 * Strips public schema prefixes from DDL fragments while keeping non-regclass URL/text
 * string literals intact. Also strips public. from nextval('public.seq'::regclass).
 */
function stripPublicSchemaPrefix(sqlFrag) {
  if (!sqlFrag || typeof sqlFrag !== 'string') return sqlFrag;
  let out = '';
  let i = 0;
  while (i < sqlFrag.length) {
    if (sqlFrag[i] === "'") {
      let j = i + 1;
      while (j < sqlFrag.length) {
        if (sqlFrag[j] === "'" && sqlFrag[j + 1] === "'") {
          j += 2;
          continue;
        }
        if (sqlFrag[j] === "'") {
          j++;
          break;
        }
        j++;
      }
      let lit = sqlFrag.slice(i, j);
      if (sqlFrag.startsWith('::regclass', j)) {
        lit = lit.replace(/^'(?:"public"|public)\./, "'");
      }
      out += lit;
      i = j;
      continue;
    }
    if (sqlFrag.startsWith('"public".', i)) {
      i += '"public".'.length;
      continue;
    }
    if (sqlFrag.startsWith('public.', i) && (i === 0 || !/[a-zA-Z0-9_$.]/.test(sqlFrag[i - 1]))) {
      i += 'public.'.length;
      continue;
    }
    out += sqlFrag[i];
    i++;
  }
  return out;
}

/**
 * Parses PostgreSQL array values (either JS arrays or raw PG '{col1,col2}' text returned
 * by node-postgres for OID 1003 name[]) into a JS string array.
 */
function normalizePgColumnArray(val) {
  if (Array.isArray(val)) {
    return val.map((item) => String(item));
  }
  if (typeof val !== 'string') return [];
  const trimmed = val.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return [];
  const inner = trimmed.slice(1, -1);
  if (!inner) return [];
  const result = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === '"') {
      let item = '';
      i++;
      while (i < inner.length) {
        if (inner[i] === '\\' && i + 1 < inner.length) {
          item += inner[i + 1];
          i += 2;
        } else if (inner[i] === '"' && inner[i + 1] === '"') {
          item += '"';
          i += 2;
        } else if (inner[i] === '"') {
          i++;
          break;
        } else {
          item += inner[i++];
        }
      }
      result.push(item);
      if (inner[i] === ',') i++;
    } else {
      let nextComma = inner.indexOf(',', i);
      if (nextComma === -1) nextComma = inner.length;
      result.push(inner.slice(i, nextComma));
      i = nextComma + 1;
    }
  }
  return result;
}

/**
 * Executes a query requesting raw wire text for temporal, numeric, bigint, float, and JSON OIDs
 * so both node-postgres (pg) and PGlite return lossless, timezone-invariant scalars.
 */
async function queryRowsRaw(executor, sql, params = []) {
  if (typeof executor.execProtocolRaw === 'function') {
    return executor.query(sql, params, { parsers: RAW_PGLITE_PARSERS });
  }
  const pgTypes = getPgTypes();
  return executor.query({
    text: sql,
    values: params,
    types: {
      getTypeParser(oid, format) {
        if (RAW_PASSTHROUGH_OIDS.has(oid) && format !== 'binary') {
          return (val) => (val === null || val === undefined ? null : String(val));
        }
        if (pgTypes && typeof pgTypes.getTypeParser === 'function') {
          return pgTypes.getTypeParser(oid, format);
        }
        return (val) => val;
      },
    },
  });
}

function normalizeDecimalCanonical(raw) {
  const s = String(raw).trim();
  if (/^(NaN|-?Infinity)$/i.test(s)) return s;
  const match = /^([+-])?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!match || (!match[2] && !match[3])) return s;

  const sign = match[1] === '-' ? '-' : '';
  let intPart = match[2] || '0';
  let fracPart = match[3] || '';
  const exp = match[4] ? Number(match[4]) : 0;

  if (exp !== 0 && Number.isInteger(exp)) {
    const digits = intPart + fracPart;
    const decPos = intPart.length + exp;
    if (decPos <= 0) {
      intPart = '0';
      fracPart = '0'.repeat(-decPos) + digits;
    } else if (decPos >= digits.length) {
      intPart = digits + '0'.repeat(decPos - digits.length);
      fracPart = '';
    } else {
      intPart = digits.slice(0, decPos);
      fracPart = digits.slice(decPos);
    }
  }

  intPart = intPart.replace(/^0+(?=\d)/, '') || '0';
  fracPart = fracPart.replace(/0+$/, '');
  if (intPart === '0' && fracPart === '') return '0';
  return fracPart ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
}

function normalizePgTimestampCanonical(raw) {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? String(raw) : raw.toISOString();
  }
  const s = String(raw).trim();
  if (/^-?infinity$/i.test(s)) return s.toLowerCase();

  // Matches YYYY-MM-DD[ T]HH:MM:SS[.ffffff][Z|+HH[:MM]|-HH[:MM]]
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(s);
  if (!m) {
    const parsed = Date.parse(s);
    return Number.isNaN(parsed) ? s : new Date(parsed).toISOString();
  }

  const [, yr, mo, dy, hr, mi, sc, fracRaw = '', tzRaw = ''] = m;
  const micro = (fracRaw + '000000').slice(0, 6);
  if (!tzRaw) {
    return `${yr}-${mo}-${dy}T${hr}:${mi}:${sc}.${micro}`;
  }

  let offsetMinutes = 0;
  if (tzRaw.toUpperCase() !== 'Z') {
    const tzClean = tzRaw.replace(':', '');
    const tzSign = tzClean[0] === '-' ? -1 : 1;
    const tzH = Number(tzClean.slice(1, 3));
    const tzM = Number(tzClean.slice(3, 5) || '0');
    offsetMinutes = tzSign * (tzH * 60 + tzM);
  }
  const utcMs = Date.UTC(Number(yr), Number(mo) - 1, Number(dy), Number(hr), Number(mi), Number(sc)) - offsetMinutes * 60000;
  const d = new Date(utcMs);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const sec = String(d.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${min}:${sec}.${micro}Z`;
}

function normalizePgDateCanonical(raw) {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return String(raw);
    const yyyy = String(raw.getFullYear()).padStart(4, '0');
    const mm = String(raw.getMonth() + 1).padStart(2, '0');
    const dd = String(raw.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
  const s = String(raw).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : s;
}

function canonicalSortObject(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(canonicalSortObject);
  const sorted = {};
  for (const k of Object.keys(obj).sort()) {
    sorted[k] = canonicalSortObject(obj[k]);
  }
  return sorted;
}

function stableStringify(val) {
  return JSON.stringify(canonicalSortObject(val));
}

function canonicalizeElementByUdt(val, baseUdt, formattedType) {
  if (val === null || val === undefined) return null;

  if (val && typeof val === 'object') {
    if (val.__stroom_type === 'bytea') return { __bytea_b64: val.b64 };
    if (val.__stroom_type === 'bigint') return { __bigint: String(val.value).trim() };
    if (val.__stroom_type === 'float_special') return { __float_special: String(val.value) };
    if (val.__stroom_type === 'json') {
      try {
        const parsed = JSON.parse(val.text);
        return baseUdt === 'json'
          ? { __json_text: val.text }
          : { __jsonb: canonicalSortObject(parsed) };
      } catch {
        return { __json_raw: val.text };
      }
    }
  }

  if (Buffer.isBuffer(val) || ArrayBuffer.isView(val)) {
    return { __bytea_b64: Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64') };
  }

  const udt = String(baseUdt || '').toLowerCase();
  const fmt = String(formattedType || '').toLowerCase();

  if (udt.startsWith('_')) {
    const elemUdt = udt.slice(1);
    const arr = Array.isArray(val) ? val : normalizePgColumnArray(String(val));
    return arr.map((el) => canonicalizeElementByUdt(el, elemUdt, elemUdt));
  }

  if (udt === 'date' || fmt === 'date') {
    return normalizePgDateCanonical(val);
  }
  if (udt === 'timestamptz' || udt === 'timestamp' || fmt.startsWith('timestamp')) {
    return normalizePgTimestampCanonical(val);
  }
  if (udt === 'numeric' || udt === 'decimal' || fmt.startsWith('numeric')) {
    return normalizeDecimalCanonical(val);
  }
  if (udt === 'int8' || fmt === 'bigint') {
    return { __bigint: String(val).trim() };
  }
  if (udt === 'float4' || udt === 'float8' || fmt === 'real' || fmt === 'double precision') {
    const rawStr = String(val).trim();
    if (/^(NaN|-?Infinity)$/i.test(rawStr)) return { __float_special: rawStr };
    const n = Number(val);
    if (Object.is(n, -0)) return { __float_special: '-0' };
    return Number.isFinite(n) ? n : { __float_special: rawStr };
  }
  if (udt === 'json' || udt === 'jsonb') {
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        return udt === 'json' ? { __json_text: val } : { __jsonb: canonicalSortObject(parsed) };
      } catch {
        return val;
      }
    }
    return udt === 'json' ? { __json_text: JSON.stringify(val) } : { __jsonb: canonicalSortObject(val) };
  }
  if (udt === 'bool' || fmt === 'boolean') {
    return typeof val === 'string' ? val.toLowerCase() === 'true' || val === 't' : Boolean(val);
  }
  if (udt === 'int2' || udt === 'int4' || fmt === 'smallint' || fmt === 'integer') {
    return typeof val === 'string' && /^-?\d+$/.test(val.trim()) ? Number(val) : val;
  }

  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? String(val) : val.toISOString();
  }
  if (typeof val === 'object') {
    return canonicalSortObject(val);
  }
  return val;
}

/**
 * Normalizes a cell value into a canonical deterministic form for cross-engine hashing.
 */
function canonicalizeHashValue(val, colMeta) {
  return canonicalizeElementByUdt(val, colMeta?.udt_name, colMeta?.formatted_type);
}

function buildCanonicalRowObject(row, colMap) {
  const out = {};
  for (const key of Object.keys(row).sort()) {
    out[key] = canonicalizeHashValue(row[key], colMap.get(key));
  }
  return out;
}

/**
 * Computes a deterministic, retrieval-order-independent multiset SHA-256 hash over rows.
 * - Independent of PostgreSQL heap/index/locale ORDER BY differences
 * - Preserves duplicate row multiplicity in keyless tables
 * - Uses sorted column keys and type-aware canonical values
 */
function computeTableRowsHash(rows, columnsMeta) {
  const colMap = new Map((columnsMeta || []).map((c) => [c.column_name, c]));
  const serializedRows = (rows || []).map((row) => stableStringify(buildCanonicalRowObject(row, colMap)));
  serializedRows.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return crypto.createHash('sha256').update(JSON.stringify(serializedRows)).digest('hex');
}

/**
 * Computes privacy-safe structural diagnostics for a table hash mismatch (ZERO row values or PII).
 */
function diagnoseTableRowHashMismatch(expectedRows, actualRows, columnsMeta) {
  const colMap = new Map((columnsMeta || []).map((c) => [c.column_name, c]));
  const expectedRowStrings = (expectedRows || []).map((r) => stableStringify(buildCanonicalRowObject(r, colMap)));
  const actualRowStrings = (actualRows || []).map((r) => stableStringify(buildCanonicalRowObject(r, colMap)));

  const expCounts = new Map();
  for (const s of expectedRowStrings) expCounts.set(s, (expCounts.get(s) || 0) + 1);
  let unmatchedActualRows = 0;
  for (const s of actualRowStrings) {
    const c = expCounts.get(s) || 0;
    if (c > 0) {
      expCounts.set(s, c - 1);
    } else {
      unmatchedActualRows++;
    }
  }
  let unmatchedExpectedRows = 0;
  for (const rem of expCounts.values()) unmatchedExpectedRows += rem;

  const differingColumns = [];
  for (const col of columnsMeta || []) {
    const expColVals = (expectedRows || [])
      .map((r) => stableStringify(canonicalizeHashValue(r[col.column_name], col)))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const actColVals = (actualRows || [])
      .map((r) => stableStringify(canonicalizeHashValue(r[col.column_name], col)))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const expColHash = crypto.createHash('sha256').update(JSON.stringify(expColVals)).digest('hex').slice(0, 16);
    const actColHash = crypto.createHash('sha256').update(JSON.stringify(actColVals)).digest('hex').slice(0, 16);
    if (expColHash !== actColHash) {
      differingColumns.push({
        column_name: col.column_name,
        formatted_type: col.formatted_type,
        udt_name: col.udt_name,
        expectedMultisetHash16: expColHash,
        actualMultisetHash16: actColHash,
      });
    }
  }

  return {
    expectedRowCount: (expectedRows || []).length,
    actualRowCount: (actualRows || []).length,
    unmatchedExpectedRows,
    unmatchedActualRows,
    differingColumns,
  };
}

function encodeCellForArchive(v, colMeta) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) {
    return {
      __stroom_type: 'bytea',
      b64: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64'),
    };
  }
  if (typeof v === 'bigint') {
    return { __stroom_type: 'bigint', value: v.toString() };
  }
  const udt = String(colMeta?.udt_name || '').toLowerCase();
  if (udt === 'json' || udt === 'jsonb') {
    return {
      __stroom_type: 'json',
      text: typeof v === 'string' ? v : JSON.stringify(v),
    };
  }
  if (udt === 'int8') {
    return { __stroom_type: 'bigint', value: String(v).trim() };
  }
  if (udt === 'float4' || udt === 'float8') {
    const rawStr = String(v).trim();
    if (/^(NaN|-?Infinity)$/i.test(rawStr)) {
      return { __stroom_type: 'float_special', value: rawStr };
    }
    const num = Number(v);
    if (Object.is(num, -0)) return { __stroom_type: 'float_special', value: '-0' };
    return Number.isFinite(num) ? num : { __stroom_type: 'float_special', value: rawStr };
  }
  if (udt.startsWith('_') && Array.isArray(v)) {
    const elemMeta = { udt_name: udt.slice(1) };
    return v.map((el) => encodeCellForArchive(el, elemMeta));
  }
  if (v instanceof Date) {
    if (udt === 'date') return normalizePgDateCanonical(v);
    return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  }
  return v;
}

/**
 * Encodes a JS/pg row value into a lossless JSON-safe archive representation.
 */
function encodeRowForArchive(row, columnsMeta) {
  const colMap = new Map((columnsMeta || []).map((c) => [c.column_name, c]));
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = encodeCellForArchive(v, colMap.get(k));
  }
  return out;
}

/**
 * Decodes an archived value respecting PostgreSQL column metadata before parameterized INSERT.
 */
function decodeValueForPgInsert(val, colMeta) {
  if (val === null || val === undefined) return null;
  if (val && typeof val === 'object') {
    if (val.__stroom_type === 'bytea') {
      return Buffer.from(val.b64, 'base64');
    }
    if (val.__stroom_type === 'json') {
      return val.text;
    }
    if (val.__stroom_type === 'bigint') {
      return String(val.value);
    }
    if (val.__stroom_type === 'float_special') {
      return String(val.value);
    }
  }
  const udt = String(colMeta?.udt_name || '').toLowerCase();
  const fmt = String(colMeta?.formatted_type || '').toLowerCase();
  if (udt === 'json' || udt === 'jsonb') {
    return JSON.stringify(val);
  }
  if (udt.startsWith('_')) {
    const elemMeta = { udt_name: udt.slice(1), formatted_type: udt.slice(1) };
    const arr = Array.isArray(val) ? val : [val];
    return arr.map((el) => decodeValueForPgInsert(el, elemMeta));
  }
  if (fmt === 'boolean' || udt === 'bool') {
    if (typeof val === 'string') return val.toLowerCase() === 'true' || val === 't';
    return Boolean(val);
  }
  if (typeof val === 'object') {
    return JSON.stringify(val);
  }
  return val;
}

/**
 * Computes deterministic topological parent -> child table order using Kahn's algorithm.
 * Handles disconnected components and flags circular FK edges safely if any exist.
 */
function computeTopologicalTableOrder(tableNames, foreignKeys) {
  const tableSet = new Set(tableNames);
  const adj = new Map();
  const inDegree = new Map();

  for (const t of tableNames) {
    adj.set(t, new Set());
    inDegree.set(t, 0);
  }

  for (const fk of foreignKeys || []) {
    const child = fk.table_name;
    const parent = stripPublicSchemaPrefix(fk.referenced_table || '');
    if (!parent || child === parent) continue;
    if (!tableSet.has(child) || !tableSet.has(parent)) continue;
    if (!adj.get(parent).has(child)) {
      adj.get(parent).add(child);
      inDegree.set(child, inDegree.get(child) + 1);
    }
  }

  const order = [];
  const queue = Array.from(tableNames)
    .filter((t) => inDegree.get(t) === 0)
    .sort();

  const visited = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    visited.add(current);
    order.push(current);

    const children = Array.from(adj.get(current) || []).sort();
    for (const ch of children) {
      inDegree.set(ch, inDegree.get(ch) - 1);
      if (inDegree.get(ch) === 0 && !visited.has(ch)) {
        queue.push(ch);
        queue.sort();
      }
    }
  }

  const remaining = tableNames.filter((t) => !visited.has(t)).sort();
  const hasCycles = remaining.length > 0;
  for (const t of remaining) {
    order.push(t);
  }

  return { order, hasCycles, cycleMembers: remaining };
}

function buildSqlOrderByClause(pkCols, columnsMeta) {
  if (Array.isArray(pkCols) && pkCols.length > 0) {
    return pkCols.map((c) => `${quoteIdent(c)} ASC`).join(', ');
  }
  const comparable = (columnsMeta || []).filter((c) => {
    const udt = String(c.udt_name || '').toLowerCase();
    return !['json', 'xml', 'point', 'lseg', 'box', 'path', 'polygon', 'circle'].includes(udt);
  });
  if (comparable.length > 0) {
    return comparable.map((c) => `${quoteIdent(c.column_name)} ASC NULLS LAST`).join(', ');
  }
  return '1';
}

async function detectUnsupportedPublicObjects(client) {
  const unsupported = [];

  const relRes = await client.query(`
    SELECT c.relname AS name, c.relkind::text AS kind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('v', 'm', 'p', 'f')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    ORDER BY c.relname
  `);
  for (const r of relRes.rows) {
    unsupported.push({ kind: `relation_${r.kind}`, name: r.name });
  }

  const trigRes = await client.query(`
    SELECT tg.tgname AS name, cls.relname AS table_name
    FROM pg_trigger tg
    JOIN pg_class cls ON cls.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public' AND NOT tg.tgisinternal
    ORDER BY cls.relname, tg.tgname
  `);
  for (const t of trigRes.rows) {
    unsupported.push({ kind: 'trigger', name: `${t.table_name}.${t.name}` });
  }

  const procRes = await client.query(`
    SELECT p.proname AS name, p.prokind::text AS kind
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    ORDER BY p.proname
  `);
  for (const p of procRes.rows) {
    unsupported.push({ kind: `routine_${p.kind}`, name: p.name });
  }

  const typeRes = await client.query(`
    SELECT t.typname AS name, t.typtype::text AS typtype
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    LEFT JOIN pg_class c ON c.oid = t.typrelid
    WHERE n.nspname = 'public'
      AND t.typtype IN ('c', 'd', 'r', 'm')
      AND (c.oid IS NULL OR c.relkind NOT IN ('r', 'p', 'v', 'm', 'S', 'f'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
    ORDER BY t.typname
  `);
  for (const tp of typeRes.rows) {
    unsupported.push({ kind: `type_${tp.typtype}`, name: tp.name });
  }

  const exclRes = await client.query(`
    SELECT con.conname AS name, cls.relname AS table_name
    FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public' AND con.contype = 'x'
    ORDER BY cls.relname, con.conname
  `);
  for (const x of exclRes.rows) {
    unsupported.push({ kind: 'exclusion_constraint', name: `${x.table_name}.${x.name}` });
  }

  if (unsupported.length > 0) {
    throw new Error(`UNSUPPORTED_PG_OBJECT: Cannot losslessly back up unsupported public schema objects: ${JSON.stringify(unsupported)}`);
  }
}

/**
 * Captures a complete, transactionally consistent (REPEATABLE READ) schema + data snapshot
 * from a PostgreSQL database (covering all public base tables, custom enums, types, defaults,
 * constraints, standalone indexes, sequence positions, and order-independent multiset row hashes).
 */
async function capturePostgresLogicalSnapshot(client, meta = {}) {
  await client.query(`SET LOCAL TIME ZONE 'UTC'`);
  await detectUnsupportedPublicObjects(client);

  const extensionsRes = await client.query(`
    SELECT e.extname AS name
    FROM pg_extension e
    WHERE e.extname <> 'plpgsql'
    ORDER BY e.extname
  `).catch(() => ({ rows: [] }));
  const extensions = extensionsRes.rows.map((r) => r.name);

  const enumsRes = await client.query(`
    SELECT
      t.typname AS enum_name,
      ARRAY(
        SELECT e.enumlabel::text
        FROM pg_enum e
        WHERE e.enumtypid = t.oid
        ORDER BY e.enumsortorder
      ) AS labels
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typtype = 'e'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
    ORDER BY t.typname
  `);
  const enums = enumsRes.rows.map((r) => ({
    enum_name: r.enum_name,
    labels: normalizePgColumnArray(r.labels),
  }));

  const tablesRes = await client.query(`
    SELECT c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    ORDER BY c.relname
  `);
  const tableNames = tablesRes.rows.map((r) => r.table_name);

  const colsRes = await client.query(`
    SELECT
      c.relname AS table_name,
      a.attnum::int AS ordinal_position,
      a.attname::text AS column_name,
      pg_catalog.format_type(a.atttypid, a.atttypmod) AS formatted_type,
      t.typname::text AS udt_name,
      a.attnotnull AS not_null,
      a.attidentity::text AS identity_mode,
      a.attgenerated::text AS generated_mode,
      pg_get_expr(ad.adbin, ad.adrelid) AS column_default
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY c.relname, a.attnum
  `);

  const constraintsRes = await client.query(`
    SELECT
      con.conname AS constraint_name,
      con.contype::text AS constraint_type,
      cls.relname AS table_name,
      refcls.relname AS referenced_table,
      pg_get_constraintdef(con.oid, true) AS definition,
      con.condeferrable AS deferrable,
      con.condeferred AS initially_deferred,
      ARRAY(
        SELECT att.attname::text
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
        ORDER BY k.ord
      ) AS key_columns
    FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    LEFT JOIN pg_class refcls ON refcls.oid = con.confrelid
    WHERE n.nspname = 'public' AND cls.relkind = 'r' AND con.contype IN ('p', 'u', 'c', 'f')
    ORDER BY cls.relname, con.contype, con.conname
  `);

  const indexesRes = await client.query(`
    SELECT
      cls.relname AS table_name,
      idxcls.relname AS index_name,
      pg_get_indexdef(idx.indexrelid) AS definition,
      idx.indisunique AS is_unique,
      idx.indisvalid AS is_valid
    FROM pg_index idx
    JOIN pg_class cls ON cls.oid = idx.indrelid
    JOIN pg_class idxcls ON idxcls.oid = idx.indexrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    LEFT JOIN pg_constraint con ON con.conindid = idx.indexrelid
    WHERE n.nspname = 'public' AND cls.relkind = 'r' AND con.oid IS NULL
    ORDER BY cls.relname, idxcls.relname
  `);
  const invalidIndexes = indexesRes.rows.filter((idx) => idx.is_valid === false);
  if (invalidIndexes.length > 0) {
    throw new Error(`UNSUPPORTED_PG_OBJECT: Invalid indexes present in public schema: ${JSON.stringify(invalidIndexes.map((i) => i.index_name))}`);
  }

  let seqRows = [];
  const seqRes = await client.query(`
    SELECT
      s.sequencename AS sequence_name,
      s.data_type::text AS data_type,
      s.start_value::text AS start_value,
      s.min_value::text AS min_value,
      s.max_value::text AS max_value,
      s.increment_by::text AS increment_by,
      s.cycle AS is_cycle,
      s.cache_size::text AS cache_size,
      tcls.relname AS owned_table,
      tatt.attname::text AS owned_column
    FROM pg_sequences s
    JOIN pg_class scls ON scls.relname = s.sequencename
    JOIN pg_namespace n ON n.oid = scls.relnamespace AND n.nspname = 'public'
    LEFT JOIN pg_depend dep ON dep.objid = scls.oid AND dep.deptype IN ('a', 'i')
    LEFT JOIN pg_class tcls ON tcls.oid = dep.refobjid
    LEFT JOIN pg_attribute tatt ON tatt.attrelid = dep.refobjid AND tatt.attnum = dep.refobjsubid
    WHERE s.schemaname = 'public'
    ORDER BY s.sequencename
  `);
  seqRows = seqRes.rows;

  const sequences = [];
  for (const seq of seqRows) {
    const valRes = await queryRowsRaw(
      client,
      `SELECT last_value::text AS last_value, is_called FROM "public".${quoteIdent(seq.sequence_name)}`
    );
    const cur = valRes.rows[0] || { last_value: seq.start_value, is_called: false };
    sequences.push({
      ...seq,
      last_value: String(cur.last_value),
      is_called: typeof cur.is_called === 'string' ? cur.is_called === 't' || cur.is_called === 'true' : Boolean(cur.is_called),
    });
  }

  const colsByTable = new Map();
  for (const col of colsRes.rows) {
    if (!colsByTable.has(col.table_name)) colsByTable.set(col.table_name, []);
    colsByTable.get(col.table_name).push(col);
  }

  const constraintsByTable = new Map();
  const pkColsByTable = new Map();
  const foreignKeys = [];
  for (const con of constraintsRes.rows) {
    const parsedKeys = normalizePgColumnArray(con.key_columns);
    const normalizedCon = { ...con, key_columns: parsedKeys };
    if (!constraintsByTable.has(con.table_name)) constraintsByTable.set(con.table_name, []);
    constraintsByTable.get(con.table_name).push(normalizedCon);
    if (con.constraint_type === 'p' && parsedKeys.length > 0) {
      pkColsByTable.set(con.table_name, parsedKeys);
    }
    if (con.constraint_type === 'f') {
      foreignKeys.push({
        constraint_name: con.constraint_name,
        table_name: con.table_name,
        referenced_table: con.referenced_table,
        definition: con.definition,
      });
    }
  }

  const indexesByTable = new Map();
  for (const idx of indexesRes.rows) {
    if (!indexesByTable.has(idx.table_name)) indexesByTable.set(idx.table_name, []);
    indexesByTable.get(idx.table_name).push(idx);
  }

  const topo = computeTopologicalTableOrder(tableNames, foreignKeys);
  const schemaTables = {};
  const tablesData = {};
  let totalRows = 0;

  for (const tbl of tableNames) {
    const tCols = colsByTable.get(tbl) || [];
    const tCons = constraintsByTable.get(tbl) || [];
    const tIdxs = indexesByTable.get(tbl) || [];
    const pkCols = pkColsByTable.get(tbl) || [];

    schemaTables[tbl] = {
      columns: tCols,
      constraints: tCons,
      indexes: tIdxs,
      primaryKeyColumns: pkCols,
    };

    const orderBySql = buildSqlOrderByClause(pkCols, tCols);
    const dataRes = await queryRowsRaw(client, `SELECT * FROM "public".${quoteIdent(tbl)} ORDER BY ${orderBySql}`);
    const encodedRows = dataRes.rows.map((r) => encodeRowForArchive(r, tCols));
    const rowsSha256 = computeTableRowsHash(encodedRows, tCols);

    tablesData[tbl] = {
      rowCount: encodedRows.length,
      rowsSha256,
      rows: encodedRows,
    };
    totalRows += encodedRows.length;
  }

  const schemaHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalSortObject({ tableNames, schemaTables, sequences, enums })))
    .digest('hex');

  return {
    format: ARCHIVE_FORMAT_V2,
    timestamp: new Date().toISOString(),
    ...meta,
    tableCount: tableNames.length,
    totalRows,
    schemaHash,
    topologicalOrder: topo.order,
    hasCircularForeignKeys: topo.hasCycles,
    schema: {
      extensions,
      enums,
      tableNames,
      tables: schemaTables,
      foreignKeys,
      sequences,
    },
    tables: tablesData,
  };
}

/**
 * Validates archive completeness and structural integrity before any DB writes occur.
 */
function validatePgLogicalArchiveV2(archive) {
  if (!archive || typeof archive !== 'object') {
    throw new Error('Invalid backup archive: payload must be a JSON object.');
  }
  if (archive.format !== ARCHIVE_FORMAT_V2) {
    throw new Error(
      `Incompatible archive format "${archive.format || 'unknown'}": expected "${ARCHIVE_FORMAT_V2}" with full schema, constraints, and sequences.`
    );
  }
  const tableNames = archive.schema?.tableNames;
  const schemaTables = archive.schema?.tables;
  const dataTables = archive.tables;
  if (!Array.isArray(tableNames) || !schemaTables || !dataTables) {
    throw new Error('Incomplete archive: missing schema.tableNames, schema.tables, or tables data.');
  }
  if (tableNames.length !== Number(archive.tableCount) || Object.keys(dataTables).length !== tableNames.length) {
    throw new Error(
      `Archive table count mismatch: expected ${archive.tableCount}, schema=${tableNames.length}, data=${Object.keys(dataTables).length}.`
    );
  }
  let summedRows = 0;
  for (const tbl of tableNames) {
    if (!schemaTables[tbl] || !Array.isArray(schemaTables[tbl].columns) || schemaTables[tbl].columns.length === 0) {
      throw new Error(`Incomplete archive: missing column definitions for table "${tbl}".`);
    }
    const entry = dataTables[tbl];
    if (!entry || !Array.isArray(entry.rows) || entry.rows.length !== Number(entry.rowCount)) {
      throw new Error(`Incomplete or corrupted table payload for "${tbl}".`);
    }
    const actualHash = computeTableRowsHash(entry.rows, schemaTables[tbl].columns);
    if (entry.rowsSha256 && actualHash !== entry.rowsSha256) {
      const diag = diagnoseTableRowHashMismatch(entry.rows, entry.rows, schemaTables[tbl].columns);
      throw new Error(`Archive internal rowsSha256 mismatch on table "${tbl}": ${JSON.stringify(diag)}`);
    }
    summedRows += entry.rows.length;
  }
  if (summedRows !== Number(archive.totalRows)) {
    throw new Error(`Archive totalRows mismatch: declared=${archive.totalRows}, actual=${summedRows}.`);
  }
  return { tableNames, summedRows };
}

/**
 * Atomically restores a validated stroom-pg-logical-v2 archive into a target schema
 * (or standalone DB like PGlite), enforcing topological insert order, full constraint
 * verification (PK/UNIQUE/CHECK/FK), indexes, sequence positions, and row-hash parity.
 */
async function restorePostgresArchiveAtomically(executor, archive, options = {}) {
  const { targetSchema = null } = options;
  validatePgLogicalArchiveV2(archive);

  const schemaTables = archive.schema.tables;
  const tableNames = archive.schema.tableNames;
  const foreignKeys = archive.schema.foreignKeys || [];
  const sequences = archive.schema.sequences || [];
  const enums = archive.schema.enums || [];
  const extensions = archive.schema.extensions || [];
  const topo = computeTopologicalTableOrder(tableNames, foreignKeys);

  const hasTxControl = !options.externalTransaction;
  if (hasTxControl) await executor.query('BEGIN');

  try {
    await executor.query(`SET LOCAL TIME ZONE 'UTC'`);
    if (targetSchema) {
      await executor.query(`CREATE SCHEMA ${quoteIdent(targetSchema)}`);
      await executor.query(`SET LOCAL search_path TO ${quoteIdent(targetSchema)}`);
    }

    // 0. Ensure required extensions (skip only when optional inside PGlite isolated mode) & recreate custom ENUM types
    const isPglite = typeof executor.execProtocolRaw === 'function';
    for (const extName of extensions) {
      if (isPglite && extName === 'uuid-ossp') continue;
      if (targetSchema) {
        // Extensions live in database-level schema (e.g. public); verify present rather than altering public inside isolated test
        const extCheck = await executor.query(`SELECT 1 FROM pg_extension WHERE extname = $1`, [extName]);
        if (extCheck.rows.length === 0) {
          throw new Error(`Missing required PostgreSQL extension "${extName}" for restoration.`);
        }
      } else {
        await executor.query(`CREATE EXTENSION IF NOT EXISTS ${quoteIdent(extName)}`);
      }
    }

    for (const en of enums) {
      const labelList = (en.labels || []).map((lbl) => `'${String(lbl).replace(/'/g, "''")}'`).join(', ');
      await executor.query(`CREATE TYPE ${quoteIdent(en.enum_name)} AS ENUM (${labelList})`);
    }

    // 1. Create sequences cleanly before table defaults reference nextval(...)
    for (const seq of sequences) {
      const seqIdent = quoteIdent(seq.sequence_name);
      const minClause = seq.min_value ? `MINVALUE ${seq.min_value}` : 'NO MINVALUE';
      const maxClause = seq.max_value ? `MAXVALUE ${seq.max_value}` : 'NO MAXVALUE';
      const cycleClause = seq.is_cycle ? 'CYCLE' : 'NO CYCLE';
      const typeClause = seq.data_type && seq.data_type !== 'bigint' ? `AS ${seq.data_type}` : '';
      await executor.query(
        `CREATE SEQUENCE IF NOT EXISTS ${seqIdent} ${typeClause} INCREMENT BY ${seq.increment_by || 1} ${minClause} ${maxClause} START WITH ${seq.start_value || 1} CACHE ${seq.cache_size || 1} ${cycleClause}`
      );
    }

    // 2. Create all tables with exact types, defaults, PK, UNIQUE, and CHECK constraints
    for (const tbl of topo.order) {
      const tMeta = schemaTables[tbl];
      const colDefs = tMeta.columns.map((col) => {
        const parts = [quoteIdent(col.column_name), stripPublicSchemaPrefix(col.formatted_type)];
        if (col.identity_mode === 'a') {
          parts.push('GENERATED ALWAYS AS IDENTITY');
        } else if (col.identity_mode === 'd') {
          parts.push('GENERATED BY DEFAULT AS IDENTITY');
        } else if (col.generated_mode === 's' && col.column_default) {
          parts.push(`GENERATED ALWAYS AS (${stripPublicSchemaPrefix(col.column_default)}) STORED`);
        } else if (col.column_default !== null && col.column_default !== undefined) {
          parts.push(`DEFAULT ${stripPublicSchemaPrefix(col.column_default)}`);
        }
        if (col.not_null) {
          parts.push('NOT NULL');
        }
        return parts.join(' ');
      });

      const nonFkConstraints = (tMeta.constraints || [])
        .filter((c) => c.constraint_type !== 'f')
        .map((c) => `CONSTRAINT ${quoteIdent(c.constraint_name)} ${stripPublicSchemaPrefix(c.definition)}`);

      const allDefs = [...colDefs, ...nonFkConstraints].join(',\n  ');
      await executor.query(`CREATE TABLE ${quoteIdent(tbl)} (\n  ${allDefs}\n)`);
    }

    // 3. Attach sequence ownership explicitly (no silent failure)
    for (const seq of sequences) {
      if (seq.owned_table && seq.owned_column) {
        await executor.query(
          `ALTER SEQUENCE ${quoteIdent(seq.sequence_name)} OWNED BY ${quoteIdent(seq.owned_table)}.${quoteIdent(seq.owned_column)}`
        );
      }
    }

    // 4. Insert rows in strict parent -> child topological order using batched parameterized multi-row INSERTs
    let totalRestoredRows = 0;
    for (const tbl of topo.order) {
      const tMeta = schemaTables[tbl];
      const rows = archive.tables[tbl]?.rows || [];
      if (!rows.length) continue;

      const insertableCols = tMeta.columns.filter((c) => c.generated_mode !== 's');
      if (!insertableCols.length) continue;
      const hasAlwaysIdentity = insertableCols.some((c) => c.identity_mode === 'a');
      const colNames = insertableCols.map((c) => c.column_name);
      const colListSql = colNames.map(quoteIdent).join(', ');
      const overrideSql = hasAlwaysIdentity ? ' OVERRIDING SYSTEM VALUE' : '';
      const batchSize = Math.max(1, Math.min(250, Math.floor(30000 / colNames.length)));

      for (let start = 0; start < rows.length; start += batchSize) {
        const chunk = rows.slice(start, start + batchSize);
        const vals = [];
        const tupleSqls = [];
        let pIdx = 1;
        for (const row of chunk) {
          const phs = [];
          for (const col of insertableCols) {
            phs.push(`$${pIdx++}`);
            vals.push(decodeValueForPgInsert(row[col.column_name], col));
          }
          tupleSqls.push(`(${phs.join(', ')})`);
        }
        await executor.query(
          `INSERT INTO ${quoteIdent(tbl)} (${colListSql})${overrideSql} VALUES ${tupleSqls.join(', ')}`,
          vals
        );
        totalRestoredRows += chunk.length;
      }
    }

    // 5. Add and immediately validate ALL FOREIGN KEY constraints (supports DAG + cycles safely)
    let foreignKeysApplied = 0;
    for (const tbl of topo.order) {
      const fks = (schemaTables[tbl].constraints || []).filter((c) => c.constraint_type === 'f');
      for (const fk of fks) {
        const cleanDef = stripPublicSchemaPrefix(fk.definition);
        await executor.query(
          `ALTER TABLE ${quoteIdent(tbl)} ADD CONSTRAINT ${quoteIdent(fk.constraint_name)} ${cleanDef}`
        );
        foreignKeysApplied++;
      }
    }

    // 6. Recreate all standalone indexes (including migration 0002 partial unique indexes)
    let indexesApplied = 0;
    for (const tbl of topo.order) {
      for (const idx of schemaTables[tbl].indexes || []) {
        const cleanIdxDef = stripPublicSchemaPrefix(idx.definition);
        await executor.query(cleanIdxDef);
        indexesApplied++;
      }
    }

    // 7. Restore sequence values accurately using schema-qualified identifier
    const seqPrefix = targetSchema ? `${quoteIdent(targetSchema)}.` : '';
    for (const seq of sequences) {
      const qualifiedSeq = `${seqPrefix}${quoteIdent(seq.sequence_name)}`;
      await executor.query(
        `SELECT setval($1::regclass, $2::bigint, $3::boolean)`,
        [qualifiedSeq, String(seq.last_value || seq.start_value || '1'), Boolean(seq.is_called)]
      );
    }

    // 8. Verify complete schema, row-count, deterministic hash, FK, and sequence parity
    const schemaFilter = targetSchema || 'public';
    const targetTblRes = await executor.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [schemaFilter]
    );
    const restoredTableNames = targetTblRes.rows.map((r) => r.table_name);
    const restoredSet = new Set(restoredTableNames);
    const expectedSet = new Set(tableNames);
    const parityMismatches = [];

    for (const extraTbl of restoredTableNames) {
      if (!expectedSet.has(extraTbl)) {
        parityMismatches.push({ table: extraTbl, reason: 'UNEXPECTED_EXTRA_TABLE' });
      }
    }

    for (const tbl of tableNames) {
      if (!restoredSet.has(tbl)) {
        parityMismatches.push({ table: tbl, reason: 'MISSING_TABLE' });
        continue;
      }
      const tMeta = schemaTables[tbl];
      const pkCols = normalizePgColumnArray(tMeta.primaryKeyColumns || []);
      const orderBySql = buildSqlOrderByClause(pkCols, tMeta.columns);
      const restoredRes = await queryRowsRaw(executor, `SELECT * FROM ${quoteIdent(tbl)} ORDER BY ${orderBySql}`);
      const expectedEntry = archive.tables[tbl];

      if (restoredRes.rows.length !== expectedEntry.rowCount) {
        parityMismatches.push({
          table: tbl,
          reason: 'ROW_COUNT_MISMATCH',
          expected: expectedEntry.rowCount,
          actual: restoredRes.rows.length,
        });
        continue;
      }

      const restoredEncoded = restoredRes.rows.map((r) => encodeRowForArchive(r, tMeta.columns));
      const actualHash = computeTableRowsHash(restoredEncoded, tMeta.columns);
      if (actualHash !== expectedEntry.rowsSha256) {
        const privacySafeDiag = diagnoseTableRowHashMismatch(expectedEntry.rows, restoredEncoded, tMeta.columns);
        parityMismatches.push({
          table: tbl,
          reason: 'ROW_HASH_MISMATCH',
          expected: expectedEntry.rowsSha256,
          actual: actualHash,
          diagnostic: privacySafeDiag,
        });
      }
    }

    const idxRes = await executor.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname IN ('idx_event_reg_active_unique', 'idx_coupon_redemptions_coupon_pass') ORDER BY indexname`,
      [schemaFilter]
    );

    const sequenceMismatches = [];
    for (const seq of sequences) {
      const seqStateRes = await queryRowsRaw(
        executor,
        `SELECT last_value::text AS last_value, is_called FROM ${quoteIdent(seq.sequence_name)}`
      );
      const actualSeq = seqStateRes.rows[0];
      const actualIsCalled = actualSeq
        ? typeof actualSeq.is_called === 'string'
          ? actualSeq.is_called === 't' || actualSeq.is_called === 'true'
          : Boolean(actualSeq.is_called)
        : null;
      if (
        !actualSeq ||
        String(actualSeq.last_value) !== String(seq.last_value) ||
        actualIsCalled !== Boolean(seq.is_called)
      ) {
        sequenceMismatches.push({
          sequence: seq.sequence_name,
          expected: { last_value: String(seq.last_value), is_called: Boolean(seq.is_called) },
          actual: actualSeq ? { last_value: String(actualSeq.last_value), is_called: actualIsCalled } : null,
        });
      }
    }

    if (parityMismatches.length > 0 || sequenceMismatches.length > 0) {
      throw new Error(
        `Restore parity verification failed: tableMismatches=${JSON.stringify(parityMismatches.slice(0, 5))}, sequenceMismatches=${JSON.stringify(sequenceMismatches)}`
      );
    }

    if (hasTxControl) await executor.query('COMMIT');

    return {
      sourceTableCount: tableNames.length,
      restoredTableCount: restoredTableNames.length,
      totalRestoredRows,
      foreignKeysApplied,
      foreignKeyViolations: 0,
      indexesApplied,
      enumsRestored: enums.length,
      sequencesRestored: sequences.length,
      sequenceMismatches: 0,
      sequenceParityVerified: true,
      migration0002IndexesFound: idxRes.rows.map((r) => r.indexname),
      topologicalOrderCount: topo.order.length,
      hasCircularForeignKeys: topo.hasCycles,
      rowHashMismatches: 0,
      parityMismatches: 0,
    };
  } catch (err) {
    if (hasTxControl) {
      await executor.query('ROLLBACK').catch(() => {});
    }
    throw err;
  }
}

module.exports = {
  ARCHIVE_FORMAT_V2,
  stripPublicSchemaPrefix,
  normalizePgColumnArray,
  computeTopologicalTableOrder,
  computeTableRowsHash,
  diagnoseTableRowHashMismatch,
  capturePostgresLogicalSnapshot,
  validatePgLogicalArchiveV2,
  restorePostgresArchiveAtomically,
};
