'use strict';

const { openDatabase, resetDbHandle, getDb } = require('../src/db');

/**
 * Tests run against in-memory SQLite by default. Set TEST_DATABASE_URL to a throwaway
 * Postgres database to run the same suite against the Postgres adapter (tables are wiped).
 */
async function openTestDatabase() {
  resetDbHandle();
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return openDatabase({ sqlitePath: ':memory:' });
  await openDatabase({ databaseUrl: url });
  await getDb().exec(
    'TRUNCATE game_waitlist, game_full_notices, event_invitees, event_invites, event_rsvps, events, rsvps, announcements, scheduled_announcements, job_logs, job_runs, game_nights, players, admin_users, sessions, settings, setup_tokens, temp_organizer_grants, hosts RESTART IDENTITY CASCADE'
  );
  return getDb();
}

async function closeTestDatabase() {
  const { closeDatabase } = require('../src/db');
  await closeDatabase();
}

module.exports = { openTestDatabase, closeTestDatabase };
