const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAGIC = Buffer.from('STROOMENC1', 'ascii'); // 10 bytes
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const MIN_PASSPHRASE_LEN = 24;

function validatePassphrase(passphrase) {
  if (!passphrase || typeof passphrase !== 'string' || passphrase.trim().length < MIN_PASSPHRASE_LEN) {
    throw new Error(
      `BACKUP_ENCRYPTION_KEY must be set to at least ${MIN_PASSPHRASE_LEN} characters before creating or decrypting backups.`
    );
  }
  return passphrase.trim();
}

function deriveKey(passphrase, salt) {
  return crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
}

/**
 * Encrypts a plaintext buffer using AES-256-GCM + scrypt key derivation
 * and returns ciphertext bytes plus integrity metadata.
 */
function encryptBackupBuffer(plainBuffer, passphrase) {
  const secret = validatePassphrase(passphrase);
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(secret, salt);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const payload = Buffer.concat([MAGIC, salt, iv, authTag, encrypted]);

  return {
    encryptedBuffer: payload,
    plaintextSha256: crypto.createHash('sha256').update(plainBuffer).digest('hex'),
    ciphertextSha256: crypto.createHash('sha256').update(payload).digest('hex'),
    plaintextBytes: plainBuffer.length,
    ciphertextBytes: payload.length,
  };
}

/**
 * Decrypts an AES-256-GCM STROOM backup buffer and optionally verifies plaintext SHA-256.
 */
function decryptBackupBuffer(encryptedBuffer, passphrase, expectedPlaintextSha256) {
  const secret = validatePassphrase(passphrase);
  const minLen = MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN + 1;
  if (!Buffer.isBuffer(encryptedBuffer) || encryptedBuffer.length < minLen) {
    throw new Error('Backup file is corrupted or truncated.');
  }
  const fileMagic = encryptedBuffer.subarray(0, MAGIC.length);
  if (!fileMagic.equals(MAGIC)) {
    throw new Error('Invalid backup magic header; unsupported or corrupted archive.');
  }

  let offset = MAGIC.length;
  const salt = encryptedBuffer.subarray(offset, offset + SALT_LEN);
  offset += SALT_LEN;
  const iv = encryptedBuffer.subarray(offset, offset + IV_LEN);
  offset += IV_LEN;
  const authTag = encryptedBuffer.subarray(offset, offset + TAG_LEN);
  offset += TAG_LEN;
  const ciphertext = encryptedBuffer.subarray(offset);

  const key = deriveKey(secret, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const plainBuffer = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  const actualPlaintextSha256 = crypto.createHash('sha256').update(plainBuffer).digest('hex');
  if (expectedPlaintextSha256 && actualPlaintextSha256 !== expectedPlaintextSha256) {
    throw new Error('Decrypted backup failed SHA-256 integrity verification.');
  }

  return {
    plainBuffer,
    plaintextSha256: actualPlaintextSha256,
  };
}

/**
 * Encrypts a plaintext buffer to `<destBasePath>.enc` and writes `<destBasePath>.manifest.json`.
 */
function writeEncryptedBackupArchive(destBasePath, plainBuffer, passphrase, metadata = {}) {
  const dir = path.dirname(destBasePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const encPath = `${destBasePath}.enc`;
  const manifestPath = `${destBasePath}.manifest.json`;
  const result = encryptBackupBuffer(plainBuffer, passphrase);

  fs.writeFileSync(encPath, result.encryptedBuffer, { mode: 0o600 });

  const manifest = {
    version: 1,
    algorithm: 'aes-256-gcm',
    kdf: 'scrypt(N=16384,r=8,p=1)',
    createdAt: new Date().toISOString(),
    archiveFile: path.basename(encPath),
    plaintextBytes: result.plaintextBytes,
    ciphertextBytes: result.ciphertextBytes,
    plaintextSha256: result.plaintextSha256,
    ciphertextSha256: result.ciphertextSha256,
    ...metadata,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });

  return { encPath, manifestPath, manifest };
}

/**
 * Reads, decrypts, and integrity-checks an encrypted STROOM backup archive.
 */
function readEncryptedBackupArchive(encPath, passphrase) {
  const basePath = encPath.endsWith('.enc') ? encPath.slice(0, -4) : encPath;
  const manifestPath = `${basePath}.manifest.json`;
  let expectedSha = null;
  let manifest = null;

  if (fs.existsSync(manifestPath)) {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expectedSha = manifest.plaintextSha256 || null;
  }

  const encBuffer = fs.readFileSync(encPath);
  if (manifest?.ciphertextSha256) {
    const actualCipherSha = crypto.createHash('sha256').update(encBuffer).digest('hex');
    if (actualCipherSha !== manifest.ciphertextSha256) {
      throw new Error('Encrypted archive failed ciphertext SHA-256 verification.');
    }
  }

  const decrypted = decryptBackupBuffer(encBuffer, passphrase, expectedSha);
  return {
    ...decrypted,
    manifest,
    manifestPath: fs.existsSync(manifestPath) ? manifestPath : null,
  };
}

/**
 * Enforces count-based retention on encrypted backup archives and companion manifests.
 */
function applyEncryptedBackupRetention(targetDir, filePrefix, retainCount = 7) {
  if (!fs.existsSync(targetDir)) return [];
  const safeRetain = Math.max(1, Number(retainCount) || 7);

  const archives = fs
    .readdirSync(targetDir)
    .filter((f) => f.startsWith(filePrefix) && f.endsWith('.enc'))
    .map((f) => {
      const full = path.join(targetDir, f);
      return { name: f, full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const removed = [];
  for (let i = safeRetain; i < archives.length; i++) {
    const entry = archives[i];
    try {
      fs.unlinkSync(entry.full);
      const manifestFile = entry.full.replace(/\.enc$/, '.manifest.json');
      if (fs.existsSync(manifestFile)) {
        fs.unlinkSync(manifestFile);
      }
      removed.push(entry.name);
    } catch {
      // Ignore concurrent cleanup errors on stale files
    }
  }
  return removed;
}

module.exports = {
  MIN_PASSPHRASE_LEN,
  encryptBackupBuffer,
  decryptBackupBuffer,
  writeEncryptedBackupArchive,
  readEncryptedBackupArchive,
  applyEncryptedBackupRetention,
};
