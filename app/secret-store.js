const fs = require('fs');

// Secret files are stored as JSON: { enc: true|false, data: <base64> }.
// enc:true means the payload was encrypted with Electron safeStorage
// (the OS keychain). A saved file can exist but be unreadable on this
// machine, for example when the keychain entry that protects it is gone
// or the app identity that encrypted it has moved. Callers need to tell
// that apart from "no secret saved", so readSecret reports a state
// instead of collapsing every failure to an empty string, and it never
// hands back ciphertext as if it were the secret.
//
// readSecret(filePath, safeStorage) returns one of:
//   { state: 'missing',    value: '' }       no file saved
//   { state: 'ok',         value: secret }   read back successfully
//   { state: 'unreadable', value: '' }       a file exists but cannot be read here
function readSecret(filePath, safeStorage) {
  if (!fs.existsSync(filePath)) return { state: 'missing', value: '' };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { state: 'unreadable', value: '' };
  }
  const buf = Buffer.from(String((parsed && parsed.data) || ''), 'base64');
  if (parsed && parsed.enc) {
    if (
      !safeStorage ||
      typeof safeStorage.isEncryptionAvailable !== 'function' ||
      !safeStorage.isEncryptionAvailable()
    ) {
      return { state: 'unreadable', value: '' };
    }
    try {
      return { state: 'ok', value: safeStorage.decryptString(buf) };
    } catch {
      return { state: 'unreadable', value: '' };
    }
  }
  return { state: 'ok', value: buf.toString('utf8') };
}

// Writes a secret file, encrypting when the OS keychain is available and
// falling back to owner-only plain storage when it is not. An empty
// secret removes the file. Returns true when a secret was saved.
function writeSecret(filePath, secret, safeStorage) {
  const trimmed = String(secret || '').trim();
  if (!trimmed) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return false;
  }
  if (
    safeStorage &&
    typeof safeStorage.isEncryptionAvailable === 'function' &&
    safeStorage.isEncryptionAvailable()
  ) {
    const encrypted = safeStorage.encryptString(trimmed);
    fs.writeFileSync(filePath, JSON.stringify({ enc: true, data: encrypted.toString('base64') }), { mode: 0o600 });
  } else {
    fs.writeFileSync(filePath, JSON.stringify({ enc: false, data: Buffer.from(trimmed, 'utf8').toString('base64') }), { mode: 0o600 });
  }
  return true;
}

module.exports = { readSecret, writeSecret };
