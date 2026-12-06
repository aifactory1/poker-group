'use strict';

const JOB_RUNS_SQL = `CREATE TABLE IF NOT EXISTS job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type TEXT NOT NULL,
  game_night_id INTEGER NOT NULL,
  result TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (job_type, game_night_id)
)`;

const GRANTS_SQL = `CREATE TABLE IF NOT EXISTS temp_organizer_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id INTEGER NOT NULL,
  admin_user_id INTEGER,
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  revoked_at TEXT,
  granted_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const HOSTS_SQL = `CREATE TABLE IF NOT EXISTS hosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  address TEXT,
  phone TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
)`;

const SCHEDULED_ANNOUNCEMENTS_SQL = `CREATE TABLE IF NOT EXISTS scheduled_announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  audience TEXT NOT NULL,
  player_ids_json TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  send_at TEXT NOT NULL,
  send_at_local TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_by TEXT,
  sent_at TEXT,
  recipient_count INTEGER,
  created_at TEXT NOT NULL
)`;

const ALTERS = [
  { table: 'settings', column: 'default_venue', ddl: "TEXT NOT NULL DEFAULT ''" },
  { table: 'game_nights', column: 'venue', ddl: 'TEXT' },
  { table: 'game_nights', column: 'host_id', ddl: 'INTEGER' },
  { table: 'rsvps', column: 'set_by_name', ddl: 'TEXT' },
  { table: 'rsvps', column: 'set_by_kind', ddl: 'TEXT' },
  { table: 'rsvps', column: 'message_notify_pending_at', ddl: 'TEXT' },
  { table: 'admin_users', column: 'role', ddl: "TEXT NOT NULL DEFAULT 'owner'" },
  { table: 'admin_users', column: 'player_id', ddl: 'INTEGER' },
  { table: 'setup_tokens', column: 'purpose', ddl: "TEXT NOT NULL DEFAULT 'owner'" },
  { table: 'setup_tokens', column: 'grant_id', ddl: 'INTEGER' },
];

async function tableColumns(db, table) {
  if (db.dialect === 'postgres') {
    const rows = await db.all(
      `SELECT column_name AS name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ?`,
      [table]
    );
    return (rows || []).map((r) => r.name);
  }
  const rows = await db.all('PRAGMA table_info(' + table + ')');
  return (rows || []).map((r) => r.name);
}

async function addColumnIfMissing(db, table, column, ddl) {
  const cols = await tableColumns(db, table);
  if (cols.includes(column)) return false;
  await db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + ddl);
  return true;
}

function countValue(row) {
  if (!row) return 0;
  const v = row.n != null ? row.n : row.count;
  return Number(v || 0);
}

async function seedDefaultHostFromVenue(db) {
  const existing = await db.get('SELECT COUNT(*) AS n FROM hosts');
  if (countValue(existing) > 0) return null;
  const settings = await db.get('SELECT default_venue FROM settings WHERE id = 1');
  const name = settings && settings.default_venue != null ? String(settings.default_venue).trim() : '';
  if (!name) return null;
  const res = await db.run(
    `INSERT INTO hosts (name, address, phone, is_default, created_at) VALUES (?, ?, ?, ?, ?)`,
    [name, '', '', 1, new Date().toISOString()]
  );
  return res.lastInsertRowid || null;
}

async function applySchemaUpdates(db) {
  const grantsSql =
    db.dialect === 'postgres'
      ? GRANTS_SQL.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY')
      : GRANTS_SQL;
  await db.exec(grantsSql);
  const jobRunsSql =
    db.dialect === 'postgres'
      ? JOB_RUNS_SQL.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY')
      : JOB_RUNS_SQL;
  await db.exec(jobRunsSql);
  const hostsSql =
    db.dialect === 'postgres'
      ? HOSTS_SQL.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY')
      : HOSTS_SQL;
  await db.exec(hostsSql);
  const scheduledSql =
    db.dialect === 'postgres'
      ? SCHEDULED_ANNOUNCEMENTS_SQL.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY')
      : SCHEDULED_ANNOUNCEMENTS_SQL;
  await db.exec(scheduledSql);
  for (const a of ALTERS) {
    await addColumnIfMissing(db, a.table, a.column, a.ddl);
  }
  // Existing organizer rows created before this column should be owners.
  if (db.dialect === 'postgres') {
    await db.exec(`UPDATE admin_users SET role = 'owner' WHERE role IS NULL OR role = ''`);
  }
  await seedDefaultHostFromVenue(db);
}

module.exports = { applySchemaUpdates, tableColumns, seedDefaultHostFromVenue };
