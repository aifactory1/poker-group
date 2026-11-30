'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const backup = require('../src/backup');

describe('database backups', () => {
  let dir;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-backup-'));
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates a consistent snapshot file and prunes backups older than 30 days', () => {
    const source = path.join(dir, 'source.db');
    const destDir = path.join(dir, 'copies');
    const src = new DatabaseSync(source);
    src.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
    src.exec("INSERT INTO notes (body) VALUES ('keep me')");
    src.close();

    const now = new Date('2026-11-30T10:29:00-07:00');
    const result = backup.createBackup({ sourcePath: source, destDir, now, keepDays: 30 });
    assert.equal(result.filename, 'poker-group-backup-2026-11-30-1029.db');
    assert.equal(path.basename(result.destPath), result.filename);
    assert.ok(fs.existsSync(result.destPath));
    assert.ok(backup.isSqliteFile(result.destPath));

    const copy = new DatabaseSync(result.destPath, { readOnly: true });
    const row = copy.prepare('SELECT body FROM notes').get();
    assert.equal(row.body, 'keep me');
    copy.close();

    const staleName = 'poker-group-backup-2026-10-01-0300.db';
    const stale = path.join(destDir, staleName);
    fs.writeFileSync(stale, 'old');
    const staleTime = new Date('2026-10-30T10:29:00-07:00');
    fs.utimesSync(stale, staleTime, staleTime);

    const keepName = 'poker-group-backup-2026-11-20-0300.db';
    const keep = path.join(destDir, keepName);
    fs.writeFileSync(keep, 'recent');
    const keepTime = new Date('2026-11-20T03:00:00-07:00');
    fs.utimesSync(keep, keepTime, keepTime);

    const other = path.join(destDir, 'notes.txt');
    fs.writeFileSync(other, 'leave me');

    const pruned = backup.pruneOldBackups(destDir, { keepDays: 30, now });
    assert.deepEqual(pruned.sort(), [staleName]);
    assert.equal(fs.existsSync(stale), false);
    assert.ok(fs.existsSync(result.destPath));
    assert.ok(fs.existsSync(keep));
    assert.ok(fs.existsSync(other));
  });

  it('names backup files with America/Phoenix date and time', () => {
    assert.equal(
      backup.backupFilename(new Date('2026-12-01T00:05:00-07:00')),
      'poker-group-backup-2026-12-01-0005.db'
    );
    assert.equal(
      backup.backupFilename(new Date('2026-12-01T07:05:00.000Z')),
      'poker-group-backup-2026-12-01-0005.db'
    );
  });
});
