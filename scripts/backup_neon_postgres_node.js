/**
 * STROOM Neon Encrypted Logical Backup Utility (Node.js pg)
 * Enforces sslmode=verify-full with strict certificate & hostname verification,
 * captures a REPEATABLE READ consistent snapshot with complete schema, constraints,
 * indexes, sequences, and canonical row hashes (stroom-pg-logical-v2),
 * and writes an AES-256-GCM encrypted archive + SHA-256 manifest with retention pruning.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { writeEncryptedBackupArchive, applyEncryptedBackupRetention } = require('./lib/backupCrypto.cjs');
const { enforceVerifyFullPgConfig, inferBackupSourceLabel, assertActiveClientTls } = require('./lib/pgTls.cjs');
const { capturePostgresLogicalSnapshot } = require('./lib/pgSchemaRestore.cjs');

async function backup() {
  const outJsonArg = process.argv.find((a) => a.startsWith('--out-json='))?.slice('--out-json='.length) || process.env.OUT_JSON_PATH;
  const connectionString = process.env.DATABASE_URL || process.env.TARGET_DATABASE_URL || process.argv.find((a, i) => i >= 2 && !a.startsWith('--'));
  const encryptionKey = process.env.BACKUP_ENCRYPTION_KEY?.trim();
  const retainCount = Number(process.env.BACKUP_RETENTION_COUNT) || 7;

  console.log('================================================================');
  console.log('STROOM NEON ENCRYPTED LOGICAL BACKUP UTILITY (v2 Schema+Data)');
  console.log('================================================================');

  if (!connectionString) {
    console.error('PREFLIGHT BLOCKER: Set DATABASE_URL or TARGET_DATABASE_URL.');
    process.exit(1);
  }
  if (!encryptionKey || encryptionKey.length < 24) {
    console.error('PREFLIGHT BLOCKER: Set BACKUP_ENCRYPTION_KEY (>= 24 characters). Plaintext backups are prohibited.');
    process.exit(1);
  }

  const tlsResolved = enforceVerifyFullPgConfig(connectionString, { allowLocalInsecure: false });
  const { label: sourceLabel, hostTag } = inferBackupSourceLabel(
    new URL(tlsResolved.enforcedUri),
    process.env.BACKUP_SOURCE_LABEL || process.env.BACKUP_ENV
  );
  const client = new Client(tlsResolved.pgConfig);

  try {
    await client.connect();
    const tlsInfo = assertActiveClientTls(client, tlsResolved.host);

    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const backupData = await capturePostgresLogicalSnapshot(client, {
      sourceLabel,
      sourceHostTag: hostTag,
      database: tlsResolved.database,
      sslMode: tlsResolved.sslMode,
    });
    await client.query('COMMIT');

    const backupDir = process.env.BACKUP_DIR
      ? path.resolve(process.env.BACKUP_DIR)
      : path.resolve(__dirname, '..', 'backups');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePrefix = `neon_logical_backup_${sourceLabel}_`;
    const basePath = path.join(backupDir, `${filePrefix}${stamp}.json`);
    const plainBuffer = Buffer.from(JSON.stringify(backupData), 'utf8');

    const { encPath, manifestPath, manifest } = writeEncryptedBackupArchive(basePath, plainBuffer, encryptionKey, {
      driver: 'postgres',
      format: backupData.format,
      sourceLabel,
      sourceHostTag: hostTag,
      sslMode: tlsResolved.sslMode,
      tableCount: backupData.tableCount,
      totalRows: backupData.totalRows,
      sequenceCount: backupData.schema.sequences.length,
      foreignKeyCount: backupData.schema.foreignKeys.length,
      schemaHash: backupData.schemaHash,
    });
    const pruned = applyEncryptedBackupRetention(backupDir, filePrefix, retainCount);

    if (outJsonArg) {
      fs.writeFileSync(
        outJsonArg,
        JSON.stringify(
          {
            ok: true,
            timestamp: manifest.createdAt,
            sourceLabel,
            hostTag,
            format: backupData.format,
            encPath,
            manifestPath,
            tableCount: backupData.tableCount,
            totalRows: backupData.totalRows,
            foreignKeyCount: backupData.schema.foreignKeys.length,
            sequenceCount: backupData.schema.sequences.length,
            schemaHash: backupData.schemaHash,
            plaintextSha256: manifest.plaintextSha256,
            ciphertextSha256: manifest.ciphertextSha256,
            prunedCount: pruned.length,
          },
          null,
          2
        ),
        'utf8'
      );
    }

    console.log(`Source Label      : ${sourceLabel} (hostTag=${hostTag})`);
    console.log(`TLS Mode          : sslmode=${tlsResolved.sslMode} (${tlsInfo.protocol || 'TLS'}, cipher=${tlsInfo.cipher || 'verified'}, CN=${tlsInfo.subjectCN || tlsResolved.host}, authorized=${tlsInfo.authorized})`);
    console.log(`Format            : ${backupData.format}`);
    console.log(`Encrypted Archive : ${path.basename(encPath)}`);
    console.log(`Manifest          : ${path.basename(manifestPath)}`);
    console.log(`Tables / FKs /Seqs: ${backupData.tableCount} tables, ${backupData.schema.foreignKeys.length} FKs, ${backupData.schema.sequences.length} sequences`);
    console.log(`Total Rows        : ${backupData.totalRows}`);
    console.log(`Schema SHA-256    : ${backupData.schemaHash}`);
    console.log(`Plaintext SHA-256 : ${manifest.plaintextSha256}`);
    console.log(`Retention         : keep ${retainCount}, pruned ${pruned.length}`);
    console.log('================================================================');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('BACKUP FAILED:', err.message);
    process.exit(1);
  } finally {
    await client.end().catch(() => {});
  }
}

backup();
