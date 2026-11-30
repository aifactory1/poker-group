'use strict';

const path = require('path');
const os = require('os');
const { config, isPostgres } = require('../src/config');
const backup = require('../src/backup');

function destDirFromArgs() {
  const fromArg = process.argv[2] && String(process.argv[2]).trim();
  const fromEnv = process.env.BACKUP_DIR && String(process.env.BACKUP_DIR).trim();
  return fromArg || fromEnv || path.join(os.homedir(), 'poker-group-backups');
}

function main() {
  if (isPostgres()) {
    console.error('Automatic file backups are for the SQLite database. This instance uses Postgres.');
    process.exit(1);
  }
  const destDir = destDirFromArgs();
  const result = backup.createBackup({
    sourcePath: config.sqlitePath,
    destDir,
    keepDays: 30,
  });
  console.log('Backup written to ' + result.destPath);
  if (result.pruned.length) {
    console.log('Removed ' + result.pruned.length + ' old backup(s).');
  }
}

try {
  main();
} catch (err) {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}
