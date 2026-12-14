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

// Special events (one-off get-togethers such as a quarterly dinner). These live in their own
// tables so the weekly Monday game tables and jobs are never touched.
const EVENTS_SQL = `CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  event_date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  rsvp_deadline TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  cancel_reason TEXT,
  cancelled_at TEXT,
  invited_at TEXT,
  reminder_sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const EVENT_RSVPS_SQL = `CREATE TABLE IF NOT EXISTS event_rsvps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  player_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  party_size INTEGER NOT NULL DEFAULT 1,
  message TEXT,
  message_visibility TEXT NOT NULL DEFAULT 'organizer',
  message_notify_pending_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (event_id, player_id),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
)`;

const EVENT_INVITES_SQL = `CREATE TABLE IF NOT EXISTS event_invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  player_id INTEGER NOT NULL,
  sent_at TEXT NOT NULL,
  UNIQUE (event_id, player_id),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
)`;

const EVENT_INVITEES_SQL = `CREATE TABLE IF NOT EXISTS event_invitees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  player_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (event_id, player_id),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
)`;

// Player cap: people who asked to be told if a spot opens when the Monday game is full (first come, first served).
// notified_at is set when the "a spot opened" email went out and cleared when the game fills up again.
const GAME_WAITLIST_SQL = `CREATE TABLE IF NOT EXISTS game_waitlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_night_id INTEGER NOT NULL,
  player_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  notified_at TEXT,
  UNIQUE (game_night_id, player_id),
  FOREIGN KEY (game_night_id) REFERENCES game_nights(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
)`;

// Who already got the "This week's game is full" email, so the Sunday reminder can skip them.
const GAME_FULL_NOTICES_SQL = `CREATE TABLE IF NOT EXISTS game_full_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_night_id INTEGER NOT NULL,
  player_id INTEGER NOT NULL,
  sent_at TEXT NOT NULL,
  UNIQUE (game_night_id, player_id),
  FOREIGN KEY (game_night_id) REFERENCES game_nights(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
)`;

const ALTERS = [
  // Max players for the Monday game (people, guests included). 0 = no limit.
  { table: 'settings', column: 'max_players', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'settings', column: 'default_venue', ddl: "TEXT NOT NULL DEFAULT ''" },
  { table: 'game_nights', column: 'venue', ddl: 'TEXT' },
  { table: 'game_nights', column: 'host_id', ddl: 'INTEGER' },
  // Optional theme for a regular Monday game, e.g. "Poker & Pizza Night". NULL = plain game.
  { table: 'game_nights', column: 'theme_title', ddl: 'TEXT' },
  // 'event' (default, e.g. a dinner) or 'poker' (an extra poker night on a non-Monday).
  { table: 'events', column: 'event_type', ddl: "TEXT NOT NULL DEFAULT 'event'" },
  // Scheduled invite ("set it and forget it"): Phoenix wall time "YYYY-MM-DDTHH:MM" the invite
  // should go out. NULL = not scheduled. invite_batch_sent_at is set once the invite has gone
  // out to the invite list (scheduled send, Send now, or the create form's "Now"). Existing
  // events keep NULL in both, so nothing is auto-scheduled for them.
  { table: 'events', column: 'invite_send_at', ddl: 'TEXT' },
  { table: 'events', column: 'invite_batch_sent_at', ddl: 'TEXT' },
  { table: 'game_nights', column: 'theme_note', ddl: 'TEXT' },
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
  for (const sql of [EVENTS_SQL, EVENT_RSVPS_SQL, EVENT_INVITES_SQL, GAME_WAITLIST_SQL, GAME_FULL_NOTICES_SQL]) {
    await db.exec(
      db.dialect === 'postgres' ? sql.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY') : sql
    );
  }
  // Invitee selection for special events: events.invitees_customized = 0 means "every active
  // player with an email" (how events created before this feature behaved); 1 means the
  // organizer's explicit list in event_invitees.
  const inviteesSql =
    db.dialect === 'postgres'
      ? EVENT_INVITEES_SQL.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY')
      : EVENT_INVITEES_SQL;
  await db.exec(inviteesSql);
  await addColumnIfMissing(db, 'events', 'invitees_customized', 'INTEGER NOT NULL DEFAULT 0');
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
