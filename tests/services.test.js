'use strict';

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';


const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase, resetDbHandle, getDb } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const svc = require('../src/services');
const { holidayOnDate } = require('../src/holidays');
const { todayISO, addDaysISO, upcomingMondayOnOrAfter } = require('../src/dates');

describe('services: players, calendar, RSVP, tallies', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_PASSWORD = 'test-password-123';
    await openTestDatabase();
    await seed();
  });

  after(async () => {
    await closeTestDatabase();
  });

  it('seeds sample players and an organizer', async () => {
    const players = await svc.listPlayers();
    assert.ok(players.length >= 7);
    assert.ok(players.every((p) => p.email.endsWith('@example.com')));
    assert.ok(players.every((p) => p.rsvp_token));
    const admin = await getDb().get('SELECT * FROM admin_users WHERE email = ?', ['eric@example.com']);
    assert.ok(admin);
    assert.ok(admin.password_hash.startsWith('$2'));
  });

  it('supports player CRUD', async () => {
    const created = await svc.createPlayer({ name: 'Pat', email: 'pat@example.com', phone: '555-0100' });
    assert.equal(created.name, 'Pat');
    const updated = await svc.updatePlayer(created.id, { name: 'Patricia', email: 'pat@example.com', phone: '555-0101', active: true });
    assert.equal(updated.name, 'Patricia');
    await svc.deletePlayer(created.id);
    assert.equal(await svc.getPlayer(created.id), undefined);
  });

  it('rejects duplicate emails', async () => {
    await assert.rejects(() => svc.createPlayer({ name: 'Dup', email: 'eric@example.com' }), /already exists/);
  });

  it('skips and restores a Monday and auto-skips computed holidays', async () => {
    const game = await svc.nextScheduledGame();
    assert.ok(game);
    assert.equal(game.status, 'scheduled');

    const skipped = await svc.skipGame(game.game_date, 'Organizer skipped');
    assert.equal(skipped.status, 'skipped');
    const restored = await svc.restoreGame(game.game_date);
    assert.equal(restored.status, 'scheduled');
    assert.equal(restored.skip_reason, null);

    const mlk = '2026-01-19';
    const night = await svc.ensureGameNight(mlk);
    assert.equal(night.status, 'skipped');
    assert.match(night.skip_reason, /Martin Luther King/);
    assert.ok(holidayOnDate(mlk));

    const yomKippur = '2026-09-21'; // Monday
    const ykNight = await svc.ensureGameNight(yomKippur);
    assert.equal(ykNight.status, 'skipped');
    assert.match(ykNight.skip_reason, /Yom Kippur/);

    const erevPurim = '2027-03-22'; // Monday evening start
    const purimNight = await svc.ensureGameNight(erevPurim);
    assert.equal(purimNight.status, 'skipped');
    assert.match(purimNight.skip_reason, /Purim/);
  });

  it('counts guests toward the minimum, and an old Maybe row counts as no response', async () => {
    const game = await svc.nextScheduledGame();
    // Seed: Eric 1 + Mike 2 + Dave 1 = 4 yes people; Tom and Joe no; Sam/Chris unanswered
    let t = await svc.tallyForGame(game);
    assert.equal(t.yesPeople, 4);
    assert.equal(t.yesPlayers, 3);
    assert.equal(t.no, 2);
    assert.equal(t.unanswered, 2);
    assert.equal(t.maybe, undefined, 'there is no Maybe count any more');

    // A Maybe saved before the option was removed: still in the table, read as "no response".
    const chris = await svc.getPlayerByEmail('chris@example.com');
    const ts = new Date().toISOString();
    await getDb().run(
      'INSERT INTO rsvps (player_id, game_night_id, status, party_size, message, message_visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [chris.id, game.id, 'maybe', 1, '', 'organizer', ts, ts]
    );
    t = await svc.tallyForGame(game);
    assert.equal(t.unanswered, 2);
    assert.equal(t.yesPeople, 4);
    assert.equal(t.rows.find((r) => r.player.id === chris.id).status, 'unanswered');
    assert.equal((await svc.getRsvp(chris.id, game.id)).status, '');
    await getDb().run('DELETE FROM rsvps WHERE player_id = ? AND game_night_id = ?', [chris.id, game.id]);
    await assert.rejects(() => svc.saveRsvp(chris.id, game.id, { status: 'maybe' }), /Yes or No/);
    t = await svc.tallyForGame(game);
    assert.equal(t.meetsMinimum, false);
    assert.equal(t.minimum, 5);
  });

  it('saves an RSVP via token data and hides organizer-only messages', async () => {
    const game = await svc.nextScheduledGame();
    const sam = await svc.getPlayerByEmail('sam@example.com');
    await svc.saveRsvp(sam.id, game.id, {
      status: 'yes',
      party_size: 2,
      message: 'Secret note to Eric',
      message_visibility: 'organizer',
    });
    const t = await svc.tallyForGame(game);
    assert.equal(t.yesPeople, 6); // 4 + Sam and guest
    assert.equal(t.meetsMinimum, true);

    const view = await svc.publicWhosPlaying(game);
    const samRow = view.rows.find((r) => r.name === 'Sam');
    assert.equal(samRow.status, 'yes');
    assert.equal(samRow.coming, 2);
    assert.equal(samRow.publicMessage, '');

    const eric = view.rows.find((r) => r.name.startsWith('Eric'));
    assert.equal(eric.publicMessage, 'Hosting as usual.');

    const tom = view.rows.find((r) => r.name === 'Tom');
    assert.equal(tom.status, 'no');
    assert.equal(tom.publicMessage, ''); // Tom's note is organizer-only
  });

  it('auto-cancel cancels when under minimum after cutoff and logs notifications', async () => {
    const freshDate = addDaysISO(upcomingMondayOnOrAfter(todayISO()), 14);
    const night = await svc.ensureGameNight(freshDate);
    if (night.status !== 'scheduled') await svc.restoreGame(freshDate);
    const afterCutoff = new Date(freshDate + 'T16:05:00-07:00');
    const result = await svc.runAutoCancelJob(afterCutoff);
    assert.equal(result.ok, true);
    assert.equal(result.cancelled, true);
    assert.equal((await svc.getGameByDate(freshDate)).status, 'cancelled');
    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type IN ('auto_cancel_job', 'email')");
    assert.ok(logs.length > 0);
  });

  it('notifies the organizer after a quiet period for a private message, and includes public messages in reminder and game-day summary', async () => {
    const game = await svc.nextScheduledGame();
    const chris = await svc.getPlayerByEmail('chris@example.com');
    const before = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));

    await svc.saveRsvp(chris.id, game.id, {
      status: 'yes',
      party_size: 1,
      message: 'Running late, tell Eric only',
      message_visibility: 'organizer',
    });
    const beforeFlush = await getDb().all("SELECT * FROM job_logs WHERE job_type IN ('email', 'organizer_message')");
    assert.equal(beforeFlush.filter((l) => !beforeIds.has(l.id)).length, 0);
    await svc.runPendingMessageNotifyJob(new Date(Date.now() + svc.MESSAGE_NOTIFY_QUIET_MS + 1000));
    const afterPrivate = await getDb().all("SELECT * FROM job_logs WHERE job_type IN ('email', 'organizer_message')");
    const newPrivate = afterPrivate.filter((l) => !beforeIds.has(l.id));
    assert.ok(newPrivate.some((l) => l.job_type === 'organizer_message' && String(l.payload).includes('Running late, tell Eric only')));
    const privateEmails = newPrivate.filter((l) => l.job_type === 'email' && String(l.payload).includes('private_message'));
    assert.ok(privateEmails.length >= 1);
    assert.ok(privateEmails.every((l) => String(l.payload).includes('eric@example.com')));
    assert.ok(!privateEmails.some((l) => /mike@example.com|dave@example.com/.test(String(l.payload))));

    const midIds = new Set((await getDb().all("SELECT id FROM job_logs")).map((l) => l.id));
    await svc.saveRsvp(chris.id, game.id, {
      status: 'yes',
      party_size: 1,
      message: 'Bringing chips for everyone',
      message_visibility: 'group',
    });
    const afterPublic = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const newPublicEmails = afterPublic.filter((l) => !midIds.has(l.id));
    assert.equal(newPublicEmails.length, 0, 'no per-message emails to the group');

    const reminder = await svc.runReminderJob(new Date(addDaysISO(game.game_date, -1) + 'T10:00:00-07:00'));
    assert.equal(reminder.ok, true);
    assert.ok(reminder.publicMessages.some((line) => /Bringing chips for everyone/.test(line)));
    const reminderLog = await getDb().get(
      "SELECT * FROM job_logs WHERE job_type = 'reminder_job' ORDER BY id DESC LIMIT 1"
    );
    assert.ok(reminderLog);
    assert.match(String(reminderLog.payload), /Bringing chips for everyone/);

    const summary = await svc.runGameDaySummaryJob(new Date(game.game_date + 'T09:05:00-07:00'));
    assert.equal(summary.ok, true);
    assert.ok(summary.publicMessages.some((line) => /Bringing chips for everyone/.test(line)));
    assert.ok(summary.count >= 7);
  });

  it('records an organizer override and uses venue on invites', async () => {
    const game = await svc.nextScheduledGame();
    const chris = await svc.getPlayerByEmail('chris@example.com');
    await svc.saveRsvp(chris.id, game.id, {
      status: 'yes',
      party_size: 2,
      setBy: { name: 'Eric', kind: 'organizer' },
    });
    const tally = await svc.tallyForGame(game);
    const row = tally.rows.find((r) => r.player.email === 'chris@example.com');
    assert.equal(row.status, 'yes');
    assert.equal(row.coming, 2);
    assert.equal(row.setByName, 'Eric');

    await svc.updateSettings({ default_venue: "Eric's house" });
    const st = await svc.getSettings();
    assert.equal(await svc.effectiveVenue(game, st), "Eric's house");
    await svc.ensureGameNight('2027-03-01');
    await svc.updateGameTimes('2027-03-01', '18:00', '22:00', { venue: 'Mike\'s garage' });
    const updated = await svc.getGameByDate('2027-03-01');
    assert.equal(await svc.effectiveVenue(updated, st), "Mike's garage");
  });

  it('saves hosts, falls back to the default, and switches a game to another host', async () => {
    const { seedDefaultHostFromVenue } = require('../src/migrate');
    await getDb().run('DELETE FROM hosts');
    await getDb().run('UPDATE game_nights SET host_id = NULL');
    await svc.updateSettings({ default_venue: "Eric's house" });
    const seededId = await seedDefaultHostFromVenue(getDb());
    assert.ok(seededId);
    let hosts = await svc.listHosts();
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].name, "Eric's house");
    assert.equal(hosts[0].is_default, true);
    const again = await seedDefaultHostFromVenue(getDb());
    assert.equal(again, null);
    assert.equal((await svc.listHosts()).length, 1);

    const eric = await svc.updateHost(hosts[0].id, {
      address: '123 Felt St',
      phone: '480-555-1212',
      is_default: 1,
    });
    assert.equal(eric.address, '123 Felt St');
    const dave = await svc.createHost({
      name: "Dave's house",
      address: '9 Oak Ave',
      phone: '602-555-0100',
    });
    assert.equal(dave.is_default, false);
    await svc.setDefaultHost(dave.id);
    assert.equal((await svc.getDefaultHost()).id, dave.id);
    assert.equal((await svc.getHost(eric.id)).is_default, false);

    const game = await svc.nextScheduledGame();
    let loc = await svc.resolveLocation(game);
    assert.equal(loc.name, "Dave's house");
    assert.equal(loc.address, '9 Oak Ave');
    assert.equal(loc.source, 'default_host');

    await svc.updateGameTimes(game.game_date, game.start_time, game.end_time, { hostId: eric.id });
    loc = await svc.resolveLocation(await svc.getGame(game.id));
    assert.equal(loc.name, "Eric's house");
    assert.equal(loc.phone, '480-555-1212');
    assert.equal(loc.telHref, 'tel:+14805551212');
    assert.equal(loc.source, 'host');

    await svc.updateGameTimes(game.game_date, game.start_time, game.end_time, { hostChoice: 'custom', venue: "Pat's patio" });
    const customGame = await svc.getGame(game.id);
    assert.equal(customGame.host_id, null);
    loc = await svc.resolveLocation(customGame);
    assert.equal(loc.name, "Pat's patio");
    assert.equal(loc.source, 'custom');

    await svc.updateGameTimes(game.game_date, game.start_time, game.end_time, { hostChoice: 'default' });
    loc = await svc.resolveLocation(await svc.getGame(game.id));
    assert.equal(loc.name, "Dave's house");
    assert.equal(loc.source, 'default_host');

    await svc.deleteHost(dave.id);
    assert.equal(await svc.getHost(dave.id), null);
    loc = await svc.resolveLocation(await svc.getGame(game.id));
    assert.equal(loc.name, "Eric's house");
    assert.equal(loc.source, 'default_venue');

    await svc.deleteHost(eric.id);
    await getDb().run('UPDATE game_nights SET host_id = NULL, venue = NULL');
  });

  it('manual cancel notifies (log only), stays player-facing, and can be reinstated', async () => {
    const date = addDaysISO(upcomingMondayOnOrAfter(todayISO()), 21);
    await svc.ensureGameNight(date);
    await svc.restoreGame(date);
    const cancelled = await svc.cancelUpcomingGame(date, { reason: 'Only two can make it', cancelledBy: 'Eric' });
    assert.equal(cancelled.status, 'cancelled');
    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type IN ('cancel_game', 'email') ORDER BY id DESC LIMIT 20");
    assert.ok(logs.some((l) => l.job_type === 'cancel_game'));
    assert.ok(logs.some((l) => l.job_type === 'email' && String(l.payload).includes('Only two can make it')));
    const facing = await svc.nextPlayerFacingGame(date);
    assert.equal(facing.game_date, date);
    assert.equal(facing.status, 'cancelled');
    const scheduled = await svc.nextScheduledGame(date);
    assert.ok(!scheduled || scheduled.game_date !== date);
    const restored = await svc.restoreGame(date);
    assert.equal(restored.status, 'scheduled');
  });

  it('grants, expires, and revokes temporary organizer access', async () => {
    const { hashPassword } = require('../src/crypto-util');
    const auth = require('../src/auth');
    const mike = await svc.getPlayerByEmail('mike@example.com');
    const owner = await getDb().get("SELECT * FROM admin_users ORDER BY id ASC LIMIT 1");
    const startsOn = todayISO();
    const mid = addDaysISO(startsOn, 2);
    const endsOn = addDaysISO(startsOn, 3);
    const afterEnd = addDaysISO(endsOn, 1);
    const granted = await svc.grantTempOrganizer({
      playerId: mike.id,
      starts_on: startsOn,
      ends_on: endsOn,
      grantedBy: owner.id,
    });
    assert.ok(granted.setupPath.startsWith('/setup/'));
    assert.equal(granted.grant.status, 'active');

    const completed = await svc.completeTempSetup(granted.token, {
      email: 'mike@example.com',
      passwordHash: hashPassword('temp-organizer-pass'),
    });
    assert.equal(completed.ok, true);
    const tempAdmin = completed.admin;
    assert.equal(tempAdmin.role, 'temp');
    assert.ok(await svc.getActiveGrantForAdmin(tempAdmin.id, mid));
    assert.equal(await svc.getActiveGrantForAdmin(tempAdmin.id, afterEnd), undefined);

    await svc.revokeGrant(granted.grant.id);
    const revoked = await svc.getGrant(granted.grant.id);
    assert.equal(revoked.status, 'revoked');
    assert.equal(await svc.getActiveGrantForAdmin(tempAdmin.id, mid), undefined);
  });

  it('sends an announcement only to selected players', async () => {
    const game = await svc.nextScheduledGame();
    const mike = await svc.getPlayerByEmail('mike@example.com');
    const dave = await svc.getPlayerByEmail('dave@example.com');
    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));
    const result = await svc.sendAnnouncement({
      gameId: game && game.id,
      audience: 'selected',
      playerIds: [mike.id, dave.id],
      subject: 'Selected players only',
      body: 'Just you two.',
    });
    assert.equal(result.count, 2);
    assert.equal(result.audience, 'selected');
    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
    const tos = fresh.map((p) => p.to).sort();
    assert.deepEqual(tos, ['dave@example.com', 'mike@example.com']);
    assert.ok(fresh.every((p) => p.subject.includes('Selected players only')));
    assert.ok(fresh.every((p) => String(p.text).includes('Just you two.')));
    assert.ok(fresh.every((p) => p.meta && p.meta.kind === 'announcement'));
  });

  it('rejects a selected-player announcement when nobody is checked', async () => {
    await assert.rejects(
      () => svc.sendAnnouncement({ audience: 'selected', playerIds: [], subject: 'Nope', body: 'Nope' }),
      /Select at least one player/
    );
    await assert.rejects(
      () => svc.sendAnnouncement({ audience: 'selected', playerIds: [99999], subject: 'Nope', body: 'Nope' }),
      /Select at least one player/
    );
  });

  it('sends a test announcement to a single address without emailing players', async () => {
    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));
    const result = await svc.sendTestAnnouncement({
      to: 'eric@example.com',
      subject: 'Test draft subject',
      body: 'Hello from a test.',
    });
    assert.equal(result.to, 'eric@example.com');
    assert.match(result.subject, /Test draft subject/);
    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].to, 'eric@example.com');
    assert.match(fresh[0].subject, /Test draft subject/);
    assert.match(String(fresh[0].text), /Hello from a test/);
    assert.equal(fresh[0].meta && fresh[0].meta.kind, 'announcement_test');
  });

  it('rejects a test announcement without a valid email', async () => {
    await assert.rejects(
      () => svc.sendTestAnnouncement({ to: '', subject: 'Hi', body: 'There' }),
      /A valid email is required/
    );
    await assert.rejects(
      () => svc.sendTestAnnouncement({ to: 'not-an-email', subject: 'Hi', body: 'There' }),
      /A valid email is required/
    );
  });

  it('schedules an announcement for a future Phoenix time without sending early', async () => {
    const mike = await svc.getPlayerByEmail('mike@example.com');
    const dave = await svc.getPlayerByEmail('dave@example.com');
    const now = new Date('2026-12-01T10:00:00-07:00');
    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));
    const scheduled = await svc.scheduleAnnouncement({
      audience: 'selected',
      playerIds: [mike.id, dave.id],
      subject: 'Scheduled for later',
      body: 'This should wait until 11.',
      sendAtLocal: '2026-12-01T11:00',
      createdBy: 'eric@example.com',
      now,
    });
    assert.equal(scheduled.status, 'pending');
    assert.equal(scheduled.send_at_local, '2026-12-01T11:00');
    assert.equal(scheduled.send_at, new Date('2026-12-01T11:00:00-07:00').toISOString());
    assert.deepEqual(scheduled.playerIds.slice().sort(), [dave.id, mike.id].sort());
    assert.match(scheduled.sendAtLabel, /Tue, Dec 1 at 11:00 AM/);

    const early = await svc.runScheduledAnnouncementsJob(now);
    assert.equal(early.sent, 0);
    const still = await svc.getScheduledAnnouncement(scheduled.id);
    assert.equal(still.status, 'pending');
    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    assert.equal(logs.filter((l) => !beforeIds.has(l.id)).length, 0);
    const pending = await svc.listScheduledAnnouncements({ status: 'pending' });
    assert.ok(pending.some((row) => row.id === scheduled.id));
    await svc.cancelScheduledAnnouncement(scheduled.id);
  });

  it('rejects a past or invalid scheduled time', async () => {
    const now = new Date('2026-12-01T10:00:00-07:00');
    await assert.rejects(
      () => svc.scheduleAnnouncement({ audience: 'all', subject: 'Too late', body: 'Nope', sendAtLocal: '2026-12-01T09:59', now }),
      /future date and time/
    );
    await assert.rejects(
      () => svc.scheduleAnnouncement({ audience: 'all', subject: 'Invalid', body: 'Nope', sendAtLocal: 'not-a-date', now }),
      /valid date and time/
    );
    await assert.rejects(
      () => svc.scheduleAnnouncement({ audience: 'all', subject: 'Invalid day', body: 'Nope', sendAtLocal: '2026-02-31T10:00', now }),
      /valid date and time/
    );
    await assert.rejects(
      () => svc.scheduleAnnouncement({ audience: 'selected', playerIds: [], subject: 'Nobody', body: 'Nope', sendAtLocal: '2026-12-01T11:00', now }),
      /Select at least one player/
    );
  });

  it('cancels a pending scheduled announcement so it does not send when due', async () => {
    const now = new Date('2026-12-01T10:00:00-07:00');
    const scheduled = await svc.scheduleAnnouncement({
      audience: 'all',
      subject: 'Please cancel me',
      body: 'Should never go out.',
      sendAtLocal: '2026-12-04T11:00',
      now,
    });
    const cancelled = await svc.cancelScheduledAnnouncement(scheduled.id);
    assert.equal(cancelled.status, 'cancelled');
    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));
    const result = await svc.runScheduledAnnouncementsJob(new Date('2026-12-04T11:05:00-07:00'));
    assert.equal(result.sent, 0);
    const row = await svc.getScheduledAnnouncement(scheduled.id);
    assert.equal(row.status, 'cancelled');
    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
    assert.ok(!fresh.some((p) => String(p.subject || '').includes('Please cancel me')));
  });

  it('sends a due scheduled announcement once and records it in announcements', async () => {
    const mike = await svc.getPlayerByEmail('mike@example.com');
    const dave = await svc.getPlayerByEmail('dave@example.com');
    const now = new Date('2026-12-02T08:00:00-07:00');
    const scheduled = await svc.scheduleAnnouncement({
      audience: 'selected',
      playerIds: [mike.id, dave.id],
      subject: 'Due announcement',
      body: 'Going out at nine.',
      sendAtLocal: '2026-12-02T09:00',
      createdBy: 'eric@example.com',
      now,
    });
    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));
    const first = await svc.runScheduledAnnouncementsJob(new Date('2026-12-02T09:00:00-07:00'));
    assert.equal(first.sent, 1);
    assert.equal(first.failed, 0);
    const row = await svc.getScheduledAnnouncement(scheduled.id);
    assert.equal(row.status, 'sent');
    assert.equal(row.recipient_count, 2);
    assert.ok(row.sent_at);
    const history = await svc.listAnnouncements(5);
    assert.ok(history.some((a) => a.subject.includes('Due announcement') && a.status === 'sent' && a.recipient_count === 2));
    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
    assert.deepEqual(fresh.map((p) => p.to).sort(), ['dave@example.com', 'mike@example.com']);
    assert.ok(fresh.every((p) => p.meta && p.meta.kind === 'announcement'));
    const second = await svc.runScheduledAnnouncementsJob(new Date('2026-12-02T09:05:00-07:00'));
    assert.equal(second.sent, 0);
    const after = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    assert.equal(after.filter((l) => !beforeIds.has(l.id)).length, fresh.length);
  });

  it('does not use a login email as an organizer display name', async () => {
    const fromEmailOnly = await svc.organizerDisplayName({
      email: 'ericwald+pokersite@gmail.com',
      role: 'owner',
      player_id: null,
    });
    assert.equal(fromEmailOnly, 'the organizer');
    const eric = await svc.getPlayerByEmail('eric@example.com');
    const linked = await svc.organizerDisplayName({
      email: 'ericwald+pokersite@gmail.com',
      player_id: eric.id,
    });
    assert.equal(linked, 'Eric');
    const matched = await svc.organizerDisplayName({ email: 'eric@example.com' });
    assert.equal(matched, 'Eric');
  });
});
