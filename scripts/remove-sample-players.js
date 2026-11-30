'use strict';

/**
 * Remove seeded @example.com sample players (and their RSVPs) from the
 * current database. Does not touch other players, games, settings, or the
 * organizer login. Safe to re-run.
 *
 *   node scripts/remove-sample-players.js
 *   node scripts/remove-sample-players.js --dry-run
 */

const { openDatabase } = require('../src/db');
const svc = require('../src/services');
const { removeSamplePlayers, isSampleEmail } = require('../src/seed');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await openDatabase();
  const players = (await svc.listPlayers({ includeInactive: true })).filter((p) => isSampleEmail(p.email));
  if (!players.length) {
    console.log('No @example.com sample players found.');
    return;
  }
  if (dryRun) {
    console.log('Would remove ' + players.length + ' sample player(s): ' + players.map((p) => p.name).join(', '));
    return;
  }
  const result = await removeSamplePlayers();
  console.log('Removed ' + result.removed + ' sample player(s): ' + result.names.join(', '));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { main };
