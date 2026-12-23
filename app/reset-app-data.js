const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_DATA_NAMES = ['triage-desk', 'Triage Desk'];

/**
 * Return candidate Electron userData directories for Triage Desk on the current OS.
 */
function getUserDataDirs(platform = process.platform, homeDir = os.homedir(), env = process.env) {
  let baseDir;
  if (platform === 'darwin') {
    baseDir = path.join(homeDir, 'Library', 'Application Support');
  } else if (platform === 'win32') {
    baseDir = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  } else {
    baseDir = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  }
  return APP_DATA_NAMES.map((name) => path.join(baseDir, name));
}

/**
 * Remove each existing directory in `dirs` (or its contents if a file inside is locked).
 * Returns `{ ok, removed, skipped, errors }`.
 */
function removeAppDataDirs(dirs) {
  const removed = [];
  const skipped = [];
  const errors = [];

  for (const dir of dirs) {
    if (!dir) continue;
    if (!fs.existsSync(dir)) {
      skipped.push(dir);
      continue;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch (err) {
      // Fallback: remove individual entries inside the directory (e.g. if a runtime lockfile is held)
      let anyChildRemoved = false;
      try {
        for (const entry of fs.readdirSync(dir)) {
          const entryPath = path.join(dir, entry);
          try {
            fs.rmSync(entryPath, { recursive: true, force: true });
            removed.push(entryPath);
            anyChildRemoved = true;
          } catch (childErr) {
            errors.push(`${entryPath}: ${childErr.message}`);
          }
        }
      } catch (readErr) {
        errors.push(`${dir}: ${readErr.message}`);
      }
      if (!anyChildRemoved && errors.length === 0) {
        errors.push(`${dir}: ${err.message}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    removed,
    skipped,
    errors,
  };
}

module.exports = {
  APP_DATA_NAMES,
  getUserDataDirs,
  removeAppDataDirs,
};
