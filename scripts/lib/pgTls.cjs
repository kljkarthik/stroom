const net = require('node:net');

/**
 * Normalizes a PostgreSQL URI to enforce strict TLS (`sslmode=verify-full` with certificate
 * and hostname verification) and returns explicit pg Client/Pool options.
 */
function enforceVerifyFullPgConfig(rawUrl, options = {}) {
  const { allowLocalInsecure = true, connectionTimeoutMillis = 15000, query_timeout = 15000 } = options;
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('PostgreSQL connection URI is required.');
  }

  const parsed = new URL(rawUrl.trim());
  if (!/^postgres(ql)?:$/i.test(parsed.protocol)) {
    throw new Error(`Unsupported database protocol "${parsed.protocol}"; expected postgresql:// or postgres://.`);
  }

  const host = parsed.hostname;
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const requestedSslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();

  if (!isLocal) {
    if (process.env.PGSSL_REJECT_UNAUTHORIZED === 'false') {
      throw new Error('PGSSL_REJECT_UNAUTHORIZED=false is prohibited for remote PostgreSQL endpoints.');
    }
    if (['disable', 'allow', 'prefer'].includes(requestedSslMode)) {
      throw new Error(`Insecure sslmode=${requestedSslMode} is prohibited; sslmode=verify-full is required.`);
    }
  }

  if (!isLocal || (allowLocalInsecure === false)) {
    parsed.searchParams.delete('uselibpqcompat');
    parsed.searchParams.set('sslmode', 'verify-full');
  } else if (requestedSslMode !== 'disable') {
    parsed.searchParams.delete('uselibpqcompat');
    parsed.searchParams.set('sslmode', 'verify-full');
  }

  const disableSsl = isLocal && requestedSslMode === 'disable' && allowLocalInsecure;
  const ssl = disableSsl
    ? false
    : {
        rejectUnauthorized: true,
        ...(net.isIP(host) ? {} : { servername: host }),
      };

  return {
    host,
    port: Number(parsed.port) || 5432,
    database: parsed.pathname.replace(/^\//, '') || 'neondb',
    enforcedUri: parsed.toString(),
    sslMode: disableSsl ? 'disable' : 'verify-full',
    pgConfig: {
      host,
      port: Number(parsed.port) || 5432,
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: parsed.pathname.replace(/^\//, '') || 'neondb',
      ssl,
      connectionTimeoutMillis,
      query_timeout,
    },
  };
}

/**
 * Returns a truthful sanitized label for backup filenames and manifests so staging/branch
 * snapshots are never mislabeled as production backups.
 */
function inferBackupSourceLabel(parsedUrl, explicitLabel) {
  const hostTag = String(parsedUrl?.hostname || 'pg')
    .split('.')[0]
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 24) || 'pg';

  if (explicitLabel && typeof explicitLabel === 'string' && explicitLabel.trim()) {
    const clean = explicitLabel.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 48);
    return { label: clean, hostTag };
  }
  return { label: `staging_${hostTag}`, hostTag };
}

/**
 * Verifies the live Node.js TLSSocket on a connected pg Client/PoolClient.
 * Confirms encrypted wire transport + CA & hostname verification (even when Neon
 * terminates client TLS at its compute proxy prior to the internal daemon).
 */
function assertActiveClientTls(client, expectedHost) {
  const stream = client && client.connection ? client.connection.stream : null;
  if (!stream || stream.encrypted !== true || stream.authorized !== true) {
    throw new Error(
      `Expected verified encrypted TLSSocket to ${expectedHost || 'PostgreSQL'} (encrypted=${Boolean(stream?.encrypted)}, authorized=${Boolean(stream?.authorized)}).`
    );
  }
  const cert = typeof stream.getPeerCertificate === 'function' ? stream.getPeerCertificate() : null;
  const cipher = typeof stream.getCipher === 'function' ? stream.getCipher() : null;
  return {
    encrypted: true,
    authorized: true,
    protocol: typeof stream.getProtocol === 'function' ? stream.getProtocol() : null,
    cipher: cipher ? cipher.name : null,
    subjectCN: cert?.subject?.CN || null,
  };
}

module.exports = {
  enforceVerifyFullPgConfig,
  inferBackupSourceLabel,
  assertActiveClientTls,
};
