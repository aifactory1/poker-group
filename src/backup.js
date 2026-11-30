'use strict';

const fs = require('fs');
const path = require('path');
const { phoenixNowLocal } = require('./dates');

const BACKUP_NAME_RE = /^poker-group-backup-.+\.db$/i;

function sqlLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function backupFilename(now = new Date()) {
  const local = phoenixNowLocal(now);
  const date = local.slice(0, 10);
  const hhmm = local.slice(11, 16).replace(':', '');
  return 'poker-group-backup-' + date + '-' + hhmm + '.db';
}

function sqliteHandle(dbOrPath) {
  if (typeof dbOrPath === 'string') {
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(dbOrPath);
    return { raw, opened: raw };
  }
  if (dbOrPath && dbOrPath.dialect && dbOrPath.dialect !== 'sqlite') {
    const err = new Error('Database backups are available for the SQLite file on this server.');
    err.status = 400;
    throw err;
  }
  const raw = dbOrPath && (dbOrPath.raw || dbOrPath);
  if (!raw || typeof raw.exec !== 'function') {
    throw new Error('A SQLite database is required to make a backup.');
  }
  return { raw, opened: null };
}

function writeSqliteSnapshot(dbOrPath, destPath) {
  const dest = path.resolve(destPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) fs.unlinkSync(dest);
  const { raw, opened } = sqliteHandle(dbOrPath);
  try {
    raw.exec('VACUUM INTO ' + sqlLiteral(dest));
  } finally {
    if (opened) opened.close();
  }
  return dest;
}

function pruneOldBackups(dir, { keepDays = 30, now = new Date() } = {}) {
  const deleted = [];
  if (!dir || !fs.existsSync(dir)) return deleted;
  const cutoff = now.getTime() - Number(keepDays) * 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(dir)) {
    if (!BACKUP_NAME_RE.test(name)) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.mtimeMs >= cutoff) continue;
    fs.unlinkSync(full);
    deleted.push(name);
  }
  return deleted;
}

function createBackup({ db, sourcePath, destDir, now = new Date(), keepDays = 30, prune = true } = {}) {
  if (!destDir) throw new Error('A backup directory is required.');
  fs.mkdirSync(destDir, { recursive: true });
  const filename = backupFilename(now);
  const destPath = path.join(destDir, filename);
  writeSqliteSnapshot(db || sourcePath, destPath);
  const pruned = prune ? pruneOldBackups(destDir, { keepDays, now }) : [];
  return { destPath, filename, pruned };
}

function isSqliteFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(15);
    const n = fs.readSync(fd, buf, 0, 15, 0);
    return n >= 15 && buf.toString('utf8') === 'SQLite format 3';
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  backupFilename,
  writeSqliteSnapshot,
  pruneOldBackups,
  createBackup,
  isSqliteFile,
  BACKUP_NAME_RE,
};
