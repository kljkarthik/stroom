import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { config } from '../server/config/env';
import { db, initDatabase } from '../server/db/database';

const require = createRequire(import.meta.url);
const { writeEncryptedBackupArchive, applyEncryptedBackupRetention } = require('./lib/backupCrypto.cjs');

async function runBackup() {
  const passphrase = process.env.BACKUP_ENCRYPTION_KEY?.trim();
  if (!passphrase || passphrase.length < 24) {
    throw new Error('BACKUP_ENCRYPTION_KEY (>= 24 characters) is required to write an encrypted database backup.');
  }

  initDatabase();
  const integrity = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
  if (integrity?.integrity_check !== 'ok') {
    throw new Error(`Database integrity check failed before backup: ${JSON.stringify(integrity)}`);
  }

  const backupDir = config.backupDir;
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmpPlainPath = path.join(backupDir, `.tmp-stroom-backup-${stamp}.db`);
  const destBasePath = path.join(backupDir, `stroom-backup-${stamp}.db`);

  try {
    await db.backup(tmpPlainPath);
    const plainBuffer = fs.readFileSync(tmpPlainPath);
    const { encPath, manifest } = writeEncryptedBackupArchive(destBasePath, plainBuffer, passphrase, {
      driver: 'sqlite',
      integrityCheck: 'ok',
    });

    const retainCount = Number(process.env.BACKUP_RETENTION_COUNT) || 7;
    const pruned = applyEncryptedBackupRetention(backupDir, 'stroom-backup-', retainCount);

    console.log('[STROOM Backup] Integrity check: OK');
    console.log(`[STROOM Backup] Encrypted archive: ${path.resolve(encPath)}`);
    console.log(`[STROOM Backup] SHA-256 (plaintext): ${manifest.plaintextSha256}`);
    console.log(`[STROOM Backup] Retention policy: keep ${retainCount}, pruned ${pruned.length}`);
  } finally {
    if (fs.existsSync(tmpPlainPath)) {
      fs.unlinkSync(tmpPlainPath);
    }
  }
}

runBackup().catch((err) => {
  console.error('[STROOM Backup Failed]', err.message || err);
  process.exit(1);
});
