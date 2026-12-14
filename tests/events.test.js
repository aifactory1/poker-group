'use strict';

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';

const fs = require('fs');
const os = require('os');
const path = require('path');
const setupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-events-setup-'));
process.env.SETUP_TOKEN_PATH = path.join(setupDir, 'setup-token.json');

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getDb } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const notify = require('../src/notify');
const svc = require('../src/services');
const events = require('../src/events');
const jobs = require('../src/jobs');
const mail = require('../src/email-templates');
const { createApp } = require('../src/app');

const ENV_KEYS = ['EMAIL_PROVIDER', 'RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_REPLY_TO', 'EMAIL_TEST_TO'];
const savedEnv = {};

function phx(local) {
  return new Date(local + ':00-07:00');
}

// Fixed "now" well before the sample event so tests never depend on today's date.
const NOW = phx('2026-01-05T09:00');
const EVENT = {
  title: 'Quarterly Dinner',
  event_date: '2026-01-15', // a Thursday
  start_time: '18:30',
  location: 'Mastro\'s, 8852 E Pima Center Pkwy, Scottsdale',
  notes: 'Parking in the back.',
  rsvp_deadline: '2026-01-14',
};

async function emailLogs(kindPrefix) {
  const rows = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email' ORDER BY id");
  return rows
    .map((r) => JSON.parse(r.payload))
    .filter((p) => p.meta && String(p.meta.kind).startsWith(kindPrefix));
}

async function counts() {
  const one = async (sql) => Object.values(await getDb().get(sql))[0];
  return {
    games: await one('SELECT COUNT(*) FROM game_nights'),
    rsvps: await one('SELECT COUNT(*) FROM rsvps'),
    jobRuns: await one('SELECT COUNT(*) FROM job_runs'),
  };
}

let alice;
let bob;
let cara;
let dan;

describe('special events', () => {
  before(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    for (const key of ENV_KEYS) delete process.env[key];
    await openTestDatabase();
    await seed();
    // Sample players use @example.com (skipped by the mailer); add deliverable-looking ones.
    alice = await svc.createPlayer({ name: 'Alice', email: 'alice.events@gmail.com' });
    bob = await svc.createPlayer({ name: 'Bob', email: 'bob.events@gmail.com' });
    cara = await svc.createPlayer({ name: 'Cara', email: 'cara.events@gmail.com' });
    dan = await svc.createPlayer({ name: 'Dan', email: 'dan.events@gmail.com', active: false });
  });

  after(async () => {
    notify.setFetch();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await closeTestDatabase();
  });

  afterEach(() => notify.setFetch());

  let ev;

  it('validates input on create', async () => {
    await assert.rejects(() => events.createEvent({ ...EVENT, title: ' ' }, { now: NOW }), /title/i);
    await assert.rejects(() => events.createEvent({ ...EVENT, event_date: '' }, { now: NOW }), /date/i);
    await assert.rejects(() => events.createEvent({ ...EVENT, start_time: '' }, { now: NOW }), /time/i);
    await assert.rejects(() => events.createEvent({ ...EVENT, location: '' }, { now: NOW }), /venue/i);
    await assert.rejects(() => events.createEvent({ ...EVENT, event_date: '2026-01-04' }, { now: NOW }), /past/i);
    await assert.rejects(
      () => events.createEvent({ ...EVENT, rsvp_deadline: '2026-01-20' }, { now: NOW }),
      /on or before the event/i
    );
    const none = await getDb().get('SELECT COUNT(*) AS n FROM events');
    assert.equal(Number(none.n), 0);
  });

  it('creates an event without sending invites, and defaults the deadline to 2 days before', async () => {
    const before = (await emailLogs('event_')).length;
    const { event, invites } = await events.createEvent({ ...EVENT, rsvp_deadline: '' }, { now: NOW });
    assert.equal(invites, null);
    assert.equal(event.status, 'scheduled');
    assert.equal(event.title, 'Quarterly Dinner');
    assert.equal(event.rsvp_deadline, '2026-01-13');
    assert.equal((await emailLogs('event_')).length, before);
    assert.equal(await events.hasInvites(event.id), false);
    await getDb().run('DELETE FROM events WHERE id = ?', [event.id]);
  });

  it('creates an event and sends the invite now to active players with emails only', async () => {
    const { event, invites } = await events.createEvent(EVENT, { sendInvites: true, now: NOW });
    ev = event;
    const sent = await emailLogs('event_invite');
    const active = (await svc.listPlayers({ includeInactive: false })).length;
    assert.equal(invites.count, active);
    assert.equal(sent.length, active);
    const tos = sent.map((p) => p.to);
    assert.ok(tos.includes('alice.events@gmail.com'));
    assert.ok(!tos.includes('dan.events@gmail.com'), 'inactive players are not invited');
    const aliceMail = sent.find((p) => p.to === 'alice.events@gmail.com');
    assert.equal(aliceMail.subject, 'Quarterly Dinner: Thu Jan 15, 6:30 PM — can you make it?');
    assert.match(aliceMail.text, /Special event/);
    assert.match(aliceMail.text, /separate from the Monday game/);
    assert.match(aliceMail.text, /Venue: Mastro's/);
    assert.match(aliceMail.text, /Parking in the back/);
    const base = svc.rsvpUrl(alice) + '/event/' + event.id;
    assert.ok(aliceMail.text.includes(base + '?choice=yes'));
    assert.ok(aliceMail.text.includes(base + '?choice=no'));
    assert.ok(!aliceMail.text.includes('choice=maybe'), 'no Maybe link');
    assert.doesNotMatch(aliceMail.subject, /you're invited for/);
    assert.equal(aliceMail.meta.eventId, event.id);
    assert.equal((await events.getEvent(event.id)).invited_at != null, true);
    // Everyone is invited, so a second "send invites" sends nothing.
    const again = await events.sendEventInvites(event.id, { now: NOW });
    assert.equal(again.count, 0);
    assert.equal((await emailLogs('event_invite')).length, active);
  });

  it('skips a player with no email when inviting', async () => {
    const p = await svc.createPlayer({ name: 'Blank', email: 'blank.events@gmail.com' });
    await getDb().run('UPDATE players SET email = ? WHERE id = ?', ['', p.id]);
    const res = await events.sendEventInvites(ev.id, { now: NOW });
    assert.equal(res.count, 0);
    await assert.rejects(() => events.resendEventInvite(ev.id, p.id, { now: NOW }), /no email address/);
    await svc.deletePlayer(p.id);
  });

  it('resends the invite to one player only', async () => {
    const before = (await emailLogs('event_invite')).length;
    const res = await events.resendEventInvite(ev.id, bob.id, { now: NOW });
    assert.equal(res.ok, true);
    const logs = await emailLogs('event_invite');
    assert.equal(logs.length, before + 1);
    assert.equal(logs[logs.length - 1].to, 'bob.events@gmail.com');
    const row = await getDb().get("SELECT * FROM job_logs WHERE job_type = 'event_invite_resend'");
    assert.equal(JSON.parse(row.payload).playerId, bob.id);
    await assert.rejects(() => events.resendEventInvite(ev.id, dan.id, { now: NOW }), /not an active player/);
  });

  it('surfaces a send failure on a single resend', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.EMAIL_FROM = 'Poker Group <rsvp@myfavoritehand.com>';
    notify.setFetch(async () => ({
      ok: false,
      status: 422,
      headers: { get() { return null; } },
      async text() { return JSON.stringify({ message: 'domain is not verified' }); },
    }));
    try {
      await assert.rejects(() => events.resendEventInvite(ev.id, cara.id, { now: NOW }), /not verified/);
    } finally {
      notify.setFetch();
      for (const key of ENV_KEYS) delete process.env[key];
    }
  });

  it('records RSVPs, party size and message separately from the game', async () => {
    const before = await counts();
    const r = await events.saveEventRsvp(alice.id, ev.id, { now: NOW, status: 'yes', party_size: 2, message: 'Bringing my wife', message_visibility: 'group' });
    assert.equal(r.status, 'yes');
    assert.equal(r.party_size, 2);
    await events.saveEventRsvp(bob.id, ev.id, { now: NOW, status: 'no', party_size: 4 });
    assert.equal((await events.getEventRsvp(bob.id, ev.id)).party_size, 1);
    await assert.rejects(() => events.saveEventRsvp(cara.id, ev.id, { now: NOW, status: 'sure' }), /Yes or No/);
    await assert.rejects(() => events.saveEventRsvp(cara.id, ev.id, { now: NOW, status: 'maybe' }), /Yes or No/);
    // Bob answered before Maybe was removed: simulate the old row. It reads as no response.
    await getDb().run("UPDATE event_rsvps SET status = 'maybe' WHERE player_id = ? AND event_id = ?", [bob.id, ev.id]);
    assert.equal((await events.getEventRsvp(bob.id, ev.id)).status, '');
    const t = await events.tallyForEvent(ev);
    assert.equal(t.yesPeople, 2);
    assert.equal(t.yesPlayers, 1);
    assert.equal(t.maybe, undefined);
    assert.equal(t.no, 0);
    assert.equal(t.unanswered, t.rows.length - 1, 'an old Maybe counts as no response');
    assert.deepEqual(await counts(), before, 'no game rows touched');
    const view = await events.publicEventWhos(ev);
    const row = view.rows.find((x) => x.name === 'Alice');
    assert.equal(row.publicMessage, 'Bringing my wife');
    assert.equal(row.coming, 2);
  });

  it('debounces private notes into one organizer email with reply-to the player', async () => {
    const owner = await getDb().run(
      "INSERT INTO admin_users (email, password_hash, created_at, role) VALUES ('eric.events@gmail.com', 'x', ?, 'owner')",
      [new Date().toISOString()]
    );
    assert.ok(owner.lastInsertRowid);
    await events.saveEventRsvp(cara.id, ev.id, { now: NOW, status: 'yes', message: 'Allerg' });
    await events.saveEventRsvp(cara.id, ev.id, { now: NOW, status: 'yes', message: 'Allergic to shellfish' });
    let pending = await getDb().get('SELECT * FROM event_rsvps WHERE player_id = ? AND event_id = ?', [cara.id, ev.id]);
    assert.ok(pending.message_notify_pending_at);
    assert.equal((await emailLogs('event_private_message')).length, 0, 'nothing sent immediately');

    const soon = await events.runPendingEventMessageNotifyJob(new Date(Date.now() + 30 * 1000));
    assert.equal(soon.sent, 0, 'still inside the quiet window');

    const later = await events.runPendingEventMessageNotifyJob(new Date(Date.now() + 5 * 60 * 1000));
    assert.equal(later.sent, 1);
    const all = await emailLogs('event_private_message');
    assert.equal(all.length, (await svc.organizerNotifyEmails()).length, 'one email per organizer, once');
    const mails = all.filter((p) => p.to === 'eric.events@gmail.com');
    assert.equal(mails.length, 1);
    assert.equal(mails[0].replyTo, 'cara.events@gmail.com');
    assert.match(mails[0].text, /Allergic to shellfish/);
    assert.match(mails[0].subject, /^Quarterly Dinner — message from Cara$/);
    assert.match(mails[0].text, /Quarterly Dinner \(Thu Jan 15, 6:30 PM\)/);

    const again = await events.runPendingEventMessageNotifyJob(new Date(Date.now() + 10 * 60 * 1000));
    assert.equal(again.sent, 0, 'idempotent');
    // Group-visible notes are never emailed privately.
    await events.saveEventRsvp(cara.id, ev.id, { now: NOW, status: 'yes', message: 'See you there', message_visibility: 'group' });
    pending = await getDb().get('SELECT * FROM event_rsvps WHERE player_id = ? AND event_id = ?', [cara.id, ev.id]);
    assert.equal(pending.message_notify_pending_at, null);
    await getDb().run('DELETE FROM admin_users WHERE email = ?', ['eric.events@gmail.com']);
  });

  it('computes the reminder date: 2 days before, or the day before the deadline if sooner', () => {
    assert.equal(events.reminderDate({ event_date: '2026-01-15', rsvp_deadline: '2026-01-14' }), '2026-01-13');
    assert.equal(events.reminderDate({ event_date: '2026-01-15', rsvp_deadline: '2026-01-08' }), '2026-01-07');
    assert.equal(events.reminderDate({ event_date: '2026-01-15', rsvp_deadline: '2026-01-15' }), '2026-01-13');
  });

  it('sends one reminder to yes and no-response players (an old Maybe counts as no response), and never again', async () => {
    // Alice yes, Bob old Maybe, Cara yes -> make Cara "no", leaving seed players as non-responders.
    await events.saveEventRsvp(cara.id, ev.id, { now: NOW, status: 'no' });
    assert.equal((await emailLogs('event_reminder')).length, 0);

    const early = await events.runEventReminderJob(phx('2026-01-13T09:59'));
    assert.equal(early.sent, 0, 'not before 10:00 on the reminder day');
    assert.equal((await emailLogs('event_reminder')).length, 0);

    const due = phx('2026-01-13T10:00');
    const first = await events.runEventReminderJob(due);
    assert.equal(first.sent, 1);
    const reminders = await emailLogs('event_reminder');
    const tos = reminders.map((p) => p.to);
    assert.ok(tos.includes('alice.events@gmail.com'));
    assert.ok(tos.includes('bob.events@gmail.com'));
    assert.ok(!tos.includes('cara.events@gmail.com'), 'a No is not reminded');
    assert.ok(!tos.includes('dan.events@gmail.com'), 'inactive is not reminded');
    const aliceR = reminders.find((p) => p.to === 'alice.events@gmail.com');
    assert.equal(aliceR.subject, 'Reminder: Quarterly Dinner: Thu Jan 15, 6:30 PM');
    assert.match(aliceR.text, /down as a Yes/);
    assert.match(reminders.find((p) => p.to === 'bob.events@gmail.com').text, /haven't heard from you/);
    const nonResponder = reminders.find((p) => /example\.com$/.test(p.to));
    assert.ok(nonResponder);
    assert.match(nonResponder.text, /haven't heard from you/);
    const n = reminders.length;

    // Every-minute scheduler: a second pass, a later minute and a restart must not resend.
    assert.equal((await events.runEventReminderJob(due)).sent, 0);
    assert.equal((await events.runEventReminderJob(phx('2026-01-13T10:01'))).sent, 0);
    await jobs.tick(phx('2026-01-13T10:02'));
    await jobs.tick(phx('2026-01-14T10:00'));
    assert.equal((await emailLogs('event_reminder')).length, n);
    assert.ok((await events.getEvent(ev.id)).reminder_sent_at);
  });

  it('runs concurrent reminder passes without double-sending', async () => {
    const { event } = await events.createEvent(
      { ...EVENT, title: 'Race Dinner', event_date: '2026-02-20', rsvp_deadline: '2026-02-19' },
      { sendInvites: true, now: NOW }
    );
    const before = (await emailLogs('event_reminder')).filter((p) => p.meta.eventId === event.id).length;
    const when = phx('2026-02-18T10:00');
    await Promise.all([events.runEventReminderJob(when), events.runEventReminderJob(when), events.runEventReminderJob(when)]);
    const after = (await emailLogs('event_reminder')).filter((p) => p.meta.eventId === event.id).length;
    const active = (await svc.listPlayers({ includeInactive: false })).length;
    assert.equal(before, 0);
    assert.equal(after, active);
  });

  it('does not send a reminder when the invite itself went out after the reminder was due', async () => {
    const late = phx('2026-03-10T12:00');
    const { event } = await events.createEvent(
      { ...EVENT, title: 'Late Dinner', event_date: '2026-03-12', rsvp_deadline: '2026-03-12' },
      { now: phx('2026-03-01T09:00') }
    );
    // Reminder was due 2026-03-10 10:00; invites go out at 12:00 that day (real clock stamps sent_at).
    await getDb().run('INSERT INTO event_invites (event_id, player_id, sent_at) VALUES (?, ?, ?)', [event.id, alice.id, late.toISOString()]);
    const res = await events.runEventReminderJob(phx('2026-03-10T12:01'));
    assert.equal(res.sent, 0);
    assert.equal((await emailLogs('event_reminder')).filter((p) => p.meta.eventId === event.id).length, 0);
    assert.ok((await events.getEvent(event.id)).reminder_sent_at, 'claimed so it never fires later');
    assert.equal((await events.runEventReminderJob(phx('2026-03-11T10:00'))).sent, 0);
  });

  it('waits to remind until somebody has been invited', async () => {
    const { event } = await events.createEvent(
      { ...EVENT, title: 'Quiet Dinner', event_date: '2026-04-16', rsvp_deadline: '2026-04-15' },
      { now: NOW }
    );
    const res = await events.runEventReminderJob(phx('2026-04-14T10:00'));
    assert.equal(res.sent, 0);
    assert.equal((await events.getEvent(event.id)).reminder_sent_at, null);
  });

  it('notifies invited players of a date change only when asked', async () => {
    const before = (await emailLogs('event_update')).length;
    const quiet = await events.updateEvent(ev.id, { ...EVENT, start_time: '19:00', location: EVENT.location }, { notifyChange: false, now: NOW });
    assert.deepEqual(quiet.changes, ['Time: 6:30 PM → 7:00 PM']);
    assert.equal(quiet.notified, null);
    assert.equal((await emailLogs('event_update')).length, before);

    const loud = await events.updateEvent(
      ev.id,
      { ...EVENT, start_time: '19:00', location: 'Different Place, Tempe' },
      { notifyChange: true, now: NOW }
    );
    assert.ok(loud.notified.count >= 3);
    const updates = (await emailLogs('event_update')).slice(before);
    assert.equal(updates.length, loud.notified.count);
    assert.equal(updates[0].subject, 'Updated: Quarterly Dinner: Thu Jan 15, 7:00 PM — details changed');
    assert.match(updates[0].text, /Venue: Mastro's.* → Different Place, Tempe/);
    assert.ok(!updates.some((p) => p.to === 'dan.events@gmail.com'));

    // Changing only the notes is not a notifiable change.
    const notes = await events.updateEvent(ev.id, { ...EVENT, start_time: '19:00', location: 'Different Place, Tempe', notes: 'New notes' }, { notifyChange: true, now: NOW });
    assert.deepEqual(notes.changes, []);
    assert.equal(notes.notified, null);
    assert.equal((await events.getEvent(ev.id)).notes, 'New notes');
  });

  it('cancels, emails everyone invited, and closes RSVPs', async () => {
    const before = await counts();
    const res = await events.cancelEvent(ev.id, { reason: 'Restaurant closed', cancelledBy: 'Eric', now: NOW });
    assert.equal(res.event.status, 'cancelled');
    const mails = await emailLogs('event_cancel');
    const forThis = mails.filter((p) => p.meta.eventId === ev.id);
    assert.equal(forThis.length, res.count);
    assert.ok(forThis.length >= 4);
    assert.ok(forThis.some((p) => p.to === 'alice.events@gmail.com'));
    assert.ok(!forThis.some((p) => p.to === 'dan.events@gmail.com'));
    assert.equal(forThis[0].subject, 'Cancelled: Quarterly Dinner: Thu Jan 15, 7:00 PM');
    assert.match(forThis[0].text, /Reason: Restaurant closed/);
    assert.match(forThis[0].text, /Cancelled by Eric/);
    await assert.rejects(() => events.cancelEvent(ev.id, { now: NOW }), /already cancelled/);
    await assert.rejects(() => events.saveEventRsvp(alice.id, ev.id, { now: NOW, status: 'yes' }), /cancelled/);
    await assert.rejects(() => events.updateEvent(ev.id, EVENT, { now: NOW }), /cancelled/);
    await assert.rejects(() => events.resendEventInvite(ev.id, alice.id, { now: NOW }), /cancelled/);
    assert.deepEqual(await counts(), before);
    assert.ok(!(await events.listUpcomingEvents(NOW)).some((e) => e.id === ev.id));
  });

  it('cancelling an event nobody was invited to sends no email', async () => {
    const { event } = await events.createEvent({ ...EVENT, title: 'Draft Dinner', event_date: '2026-05-14', rsvp_deadline: '2026-05-10' }, { now: NOW });
    const before = (await emailLogs('event_cancel')).length;
    const res = await events.cancelEvent(event.id, { now: NOW });
    assert.equal(res.count, 0);
    assert.equal((await emailLogs('event_cancel')).length, before);
  });

  it('templates read as the event, not the Monday game', () => {
    const data = {
      groupName: 'Poker Group',
      title: 'Quarterly Dinner',
      whenShort: 'Thu Jan 15, 6:30 PM',
      dateLabel: 'Thursday, January 15, 2026',
      timeLabel: '6:30 PM',
      location: 'Somewhere',
      deadlineLabel: 'Wed Jan 14',
      yesUrl: 'https://x/y?choice=yes',
      noUrl: 'https://x/y?choice=no',
      rsvpUrl: 'https://x/y',
    };
    for (const built of [mail.eventInvite(data), mail.eventReminder(data), mail.eventCancel(data), mail.eventUpdate({ ...data, changes: ['Time: a → b'] })]) {
      assert.match(built.subject, /Quarterly Dinner/);
      assert.doesNotMatch(built.subject, /Monday|game/i);
      assert.match(built.html, /Special event/);
    }
    assert.equal(mail.eventInvite(data).subject, 'Quarterly Dinner: Thu Jan 15, 6:30 PM — can you make it?');
    // The game's private-note subject is unchanged when there is no event.
    assert.equal(
      mail.privateMessage({ groupName: 'Poker Group', playerName: 'Al', dateLabel: 'x', message: 'm' }).subject,
      'Poker Group — message from Al'
    );
  });
});

describe('special events do not affect the Monday game', () => {
  before(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    await openTestDatabase();
    await seed();
    await svc.createPlayer({ name: 'Gina', email: 'gina.game@gmail.com' });
    await svc.ensureUpcomingGames(8);
  });

  after(async () => {
    await closeTestDatabase();
  });

  it('game invite, reminder, summary and auto-cancel jobs behave the same with events present', async () => {
    const game = await svc.nextPlayerFacingGame();
    assert.equal(game.status, 'scheduled');
    const tallyBefore = await svc.tallyForGame(game);
    const { event } = await events.createEvent({ ...EVENT, event_date: '2099-01-15', rsvp_deadline: '2099-01-10' }, { sendInvites: true, now: NOW });
    await events.saveEventRsvp((await svc.getPlayerByEmail('gina.game@gmail.com')).id, event.id, { status: 'yes', now: NOW });

    const gameRsvpsBefore = (await getDb().all('SELECT * FROM rsvps')).length;
    const gameLogsBefore = (await emailLogs('invite')).filter((p) => p.meta.kind === 'invite').length;
    assert.equal(gameLogsBefore, 0, 'event invites use their own kind');

    const invite = await svc.runInviteJob(new Date(), { force: true });
    assert.equal(invite.ok, true);
    const gameInvites = (await emailLogs('invite')).filter((p) => p.meta.kind === 'invite');
    assert.equal(gameInvites.length, invite.count);
    assert.ok(gameInvites.every((p) => /you're invited for/.test(p.subject)));
    assert.ok(gameInvites.every((p) => !/Quarterly Dinner/.test(p.text)));

    const reminder = await svc.runReminderJob(new Date(), { force: true });
    assert.equal(reminder.ok, true);
    // The event RSVP did not count as a game RSVP: everyone is still a non-responder for the game.
    assert.equal(reminder.count, tallyBefore.unanswered);
    assert.equal((await getDb().all('SELECT * FROM rsvps')).length, gameRsvpsBefore);

    const tally = await svc.tallyForGame(game);
    assert.equal(tally.yesPeople, tallyBefore.yesPeople);
    assert.equal(tally.unanswered, tallyBefore.unanswered);

    // Game job claims are keyed by game, not event, and are all intact.
    assert.equal(await svc.jobRunExists('invite', game.id), true);
    assert.equal(await svc.jobRunExists('reminder', game.id), true);
    const reminderMails = (await emailLogs('reminder')).filter((p) => p.meta.kind === 'reminder');
    assert.ok(reminderMails.every((p) => /RSVP for/.test(p.subject)));
  });

  it('cancelling an event does not cancel or email anything for the game', async () => {
    const game = await svc.nextPlayerFacingGame();
    const [event] = await events.listUpcomingEvents();
    const gameCancelsBefore = (await emailLogs('cancel')).filter((p) => p.meta.kind === 'cancel').length;
    await events.cancelEvent(event.id, { now: NOW });
    assert.equal((await svc.getGame(game.id)).status, 'scheduled');
    assert.equal((await emailLogs('cancel')).filter((p) => p.meta.kind === 'cancel').length, gameCancelsBefore);
  });

  it('the scheduler tick still runs game jobs when an event job fails', async () => {
    // runEventJobs swallows failures; prove it by breaking the db call it makes.
    const db = getDb();
    const origAll = db.all;
    let broke = false;
    db.all = function (sql, params) {
      if (/FROM events WHERE status = 'scheduled' AND reminder_sent_at IS NULL/.test(sql)) {
        broke = true;
        throw new Error('boom');
      }
      return origAll.call(db, sql, params);
    };
    const origError = console.error;
    console.error = () => {};
    try {
      const gameDay = phx('2026-01-09T10:00'); // a Friday: the Friday-10AM invite job
      await jobs.tick(gameDay);
    } finally {
      db.all = origAll;
      console.error = origError;
    }
    assert.equal(broke, true);
    assert.equal(jobs.lastRunKey.invite, '2026-01-09T10:00', 'Friday invite job still ran');
  });
});

// ---------- HTTP ----------

let server;
let base;

class Client {
  constructor() { this.cookies = {}; }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => k + '=' + v).join('; '); }
  store(res) {
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of set) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.cookies[pair.slice(0, i)] = pair.slice(i + 1);
    }
  }
  async get(p) {
    const res = await fetch(base + p, { headers: { cookie: this.cookieHeader() }, redirect: 'manual' });
    this.store(res);
    return { res, text: await res.text() };
  }
  async post(p, data, headers = {}) {
    const res = await fetch(base + p, {
      method: 'POST',
      headers: { cookie: this.cookieHeader(), 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(data).toString(),
      redirect: 'manual',
    });
    this.store(res);
    return { res, text: await res.text() };
  }
}

function csrfFrom(html) {
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(m, 'csrf token present');
  return m[1];
}

describe('special events over HTTP', () => {
  const admin = new Client();
  let fin;
  let eventId;
  const future = '2099-06-18';

  before(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    await openTestDatabase();
    require('../src/config').config.adminPassword = 'test-password-123';
    await seed();
    fin = await svc.createPlayer({ name: 'Finn', email: 'finn.http@gmail.com' });
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port;
    const page = await admin.get('/login');
    await admin.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await closeTestDatabase();
  });

  it('keeps event admin pages behind login', async () => {
    const anon = new Client();
    for (const p of ['/events', '/events/new', '/events/1']) {
      const { res } = await anon.get(p);
      assert.equal(res.status, 302);
      assert.match(res.headers.get('location'), /^\/login/);
    }
  });

  it('shows the Events tab and an empty dashboard card', async () => {
    const dash = await admin.get('/');
    assert.equal(dash.res.status, 200);
    assert.match(dash.text, /Next game/);
    assert.match(dash.text, /id="special-events"/);
    assert.match(dash.text, /href="\/events"/);
    assert.match(dash.text, /Nothing planned/);
  });

  it('creates an event from the form and sends invites', async () => {
    let page = await admin.get('/events/new');
    assert.equal(page.res.status, 200);
    assert.match(page.text, /<legend[^>]*>Send invite<\/legend>/);
    assert.match(page.text, /name="invite_send" value="scheduled" checked/);
    assert.doesNotMatch(page.text, /Email the invite to the selected players now/);
    const { res } = await admin.post('/events', {
      _csrf: csrfFrom(page.text),
      title: 'Summer Dinner',
      event_date: future,
      start_time: '18:30',
      location: 'The Steakhouse, 1 Main St',
      notes: '',
      rsvp_deadline: '',
      send_invites: '1',
    });
    assert.equal(res.status, 302);
    const loc = res.headers.get('location');
    assert.match(loc, /^\/events\/\d+$/);
    eventId = Number(loc.split('/').pop());
    page = await admin.get(loc);
    assert.match(page.text, /Invites sent to \d+ player/);
    assert.match(page.text, /Summer Dinner/);
    assert.match(page.text, /Cancel this event/);
    assert.match(page.text, /Resend invite/);
    assert.match(page.text, /onsubmit="return confirm\(/);
    const sent = await emailLogs('event_invite');
    assert.ok(sent.some((p) => p.to === 'finn.http@gmail.com' && /Summer Dinner: .* — can you make it\?/.test(p.subject)));
  });

  it('rejects bad input with a message and keeps the form values', async () => {
    const page = await admin.get('/events/new');
    const { res } = await admin.post('/events', { _csrf: csrfFrom(page.text), title: 'No place', event_date: future, start_time: '18:00', location: '', notes: '', rsvp_deadline: '' });
    assert.match(res.headers.get('location'), /^\/events\/new\?.*title=No\+place/);
    const form = await admin.get(res.headers.get('location'));
    assert.match(form.text, /Add a venue/);
    assert.match(form.text, /value="No place"/);
  });

  it('lists the event on the dashboard and the events page', async () => {
    const dash = await admin.get('/');
    assert.match(dash.text, /Summer Dinner/);
    assert.match(dash.text, /0 yes/);
    const list = await admin.get('/events');
    assert.match(list.text, /Summer Dinner/);
  });

  it('player answers via the emailed one-tap link, then sees who is coming', async () => {
    const player = new Client();
    const urlBase = '/rsvp/' + fin.rsvp_token + '/event/' + eventId;

    // Who's coming is hidden until the player has answered.
    let whos = await player.get(urlBase + '/whos');
    assert.equal(whos.res.status, 302);
    assert.equal(whos.res.headers.get('location'), urlBase);

    let page = await player.get(urlBase);
    assert.equal(page.res.status, 200);
    assert.match(page.text, /Special event/);
    assert.match(page.text, /Summer Dinner/);
    assert.match(page.text, /The Steakhouse/);
    assert.match(page.text, /Add a guest or message/);
    assert.match(page.text, /id="event-whos-wrap" style="margin-top:1rem;display:none"/);

    const tap = await player.get(urlBase + '?choice=yes');
    assert.equal(tap.res.status, 302);
    assert.match(tap.res.headers.get('location'), /saved=1/);
    assert.equal((await events.getEventRsvp(fin.id, eventId)).status, 'yes');

    page = await player.get(urlBase + '?saved=1');
    assert.match(page.text, /id="rsvp-status" value="yes"/);
    assert.match(page.text, />Saved</);
    assert.doesNotMatch(page.text, /id="event-whos-wrap"[^>]*display:none/);

    const post = await player.post(urlBase, {
      _csrf: csrfFrom(page.text),
      choice: 'yes',
      party_size: '2',
      message: 'Plus one',
      message_visibility: 'group',
    });
    assert.equal(post.res.status, 302);
    assert.equal((await events.getEventRsvp(fin.id, eventId)).party_size, 2);

    whos = await player.get(urlBase + '/whos');
    assert.equal(whos.res.status, 200);
    assert.match(whos.text, /Who's coming/);
    assert.match(whos.text, /Finn/);
    assert.match(whos.text, /Plus one/);
    assert.match(whos.text, /Confirmed people: <strong>2<\/strong>/);

    // JSON save used by the page script.
    const json = await fetch(base + urlBase, {
      method: 'POST',
      headers: { cookie: player.cookieHeader(), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-csrf-token': csrfFrom(page.text) },
      body: new URLSearchParams({ _csrf: csrfFrom(page.text), status: 'no' }).toString(),
    });
    assert.equal(json.status, 200);
    assert.equal((await json.json()).rsvp.status, 'no');
  });

  it('bad tokens and unknown events are 404, and the game RSVP page is unchanged', async () => {
    const anon = new Client();
    assert.equal((await anon.get('/rsvp/not-a-token/event/' + eventId)).res.status, 404);
    assert.equal((await anon.get('/rsvp/' + fin.rsvp_token + '/event/99999')).res.status, 404);
    const gamePage = await anon.get('/rsvp/' + fin.rsvp_token);
    assert.equal(gamePage.res.status, 200);
    assert.match(gamePage.text, /<strong>Game:<\/strong>/);
    assert.doesNotMatch(gamePage.text, /Summer Dinner/);
    const game = await svc.nextScheduledGame();
    assert.equal(await svc.getRsvp(fin.id, game.id), undefined, 'event RSVP is not a game RSVP');
  });

  it('shows the roster with the right headcount on the event page', async () => {
    const page = await admin.get('/events/' + eventId);
    assert.match(page.text, /id="attendees-table"/);
    assert.match(page.text, /Finn/);
    assert.match(page.text, /<div class="n">0<\/div><div class="l">Yes/);
    assert.match(page.text, /<div class="n">1<\/div><div class="l">No/);
    assert.doesNotMatch(page.text, />Maybe</);
  });

  it('resends one invite from the roster', async () => {
    const page = await admin.get('/events/' + eventId);
    const before = (await emailLogs('event_invite')).length;
    const { res } = await admin.post('/events/' + eventId + '/resend-invite/' + fin.id, { _csrf: csrfFrom(page.text) });
    assert.equal(res.status, 302);
    assert.equal((await emailLogs('event_invite')).length, before + 1);
    const after = await admin.get(res.headers.get('location').replace(/#.*/, ''));
    assert.match(after.text, /Invite sent to Finn/);
  });

  it('edits the event and offers the change notice', async () => {
    let page = await admin.get('/events/' + eventId + '/edit');
    assert.match(page.text, /Notify players of the change/);
    const before = (await emailLogs('event_update')).length;
    const { res } = await admin.post('/events/' + eventId, {
      _csrf: csrfFrom(page.text),
      title: 'Summer Dinner',
      event_date: future,
      start_time: '19:00',
      location: 'The Steakhouse, 1 Main St',
      notes: '',
      rsvp_deadline: '2099-06-10',
      notify_change: '1',
    });
    assert.equal(res.status, 302);
    assert.ok((await emailLogs('event_update')).length > before);
    page = await admin.get('/events/' + eventId);
    assert.match(page.text, /Change notice sent to/);
  });

  it('cancels from the dashboard flow, emails invitees, and the page shows it cancelled', async () => {
    const page = await admin.get('/events/' + eventId);
    assert.match(page.text, /Cancel Summer Dinner\?/);
    const before = (await emailLogs('event_cancel')).length;
    const { res } = await admin.post('/events/' + eventId + '/cancel', { _csrf: csrfFrom(page.text), reason: 'Rain' });
    assert.equal(res.status, 302);
    assert.ok((await emailLogs('event_cancel')).length > before);
    const after = await admin.get('/events/' + eventId);
    assert.match(after.text, /status-pill cancelled/);
    assert.doesNotMatch(after.text, /id="cancel-event-btn"/);
    const player = await new Client().get('/rsvp/' + fin.rsvp_token + '/event/' + eventId);
    assert.match(player.text, /Cancelled/);
    assert.match(player.text, /Rain/);
    assert.doesNotMatch(player.text, /id="rsvp-form"/);
    const dash = await admin.get('/');
    assert.match(dash.text, /Nothing planned/);
  });

  it('rejects event POSTs without a CSRF token', async () => {
    const { res } = await admin.post('/events/' + eventId + '/cancel', { reason: 'x' });
    assert.equal(res.status, 403);
  });
});

describe('special events: picking who to invite', () => {
  let a;
  let b;
  let c;
  let d;

  before(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    await openTestDatabase();
    await seed();
    // Seed players are @example.com; use real-looking addresses for the selection tests.
    await getDb().run("UPDATE players SET active = 0 WHERE email LIKE '%@example.com'");
    a = await svc.createPlayer({ name: 'Ann', email: 'ann.pick@gmail.com' });
    b = await svc.createPlayer({ name: 'Ben', email: 'ben.pick@gmail.com' });
    c = await svc.createPlayer({ name: 'Cal', email: 'cal.pick@gmail.com' });
    d = await svc.createPlayer({ name: 'Dee', email: 'dee.pick@gmail.com' });
  });

  after(async () => {
    await closeTestDatabase();
  });

  function forEvent(kind, eventId) {
    return emailLogs(kind).then((rows) => rows.filter((p) => p.meta.eventId === eventId && p.meta.kind === kind));
  }

  let ev;

  it('invites only the selected players, and the roster separates the rest', async () => {
    const { event, invites } = await events.createEvent(
      { ...EVENT, title: 'Pick Dinner', event_date: '2026-06-18', rsvp_deadline: '2026-06-17' },
      { sendInvites: true, inviteeIds: [a.id, String(b.id)], now: NOW }
    );
    ev = event;
    assert.equal(Number(event.invitees_customized), 1);
    assert.equal(invites.count, 2);
    const sent = (await forEvent('event_invite', event.id)).map((p) => p.to).sort();
    assert.deepEqual(sent, ['ann.pick@gmail.com', 'ben.pick@gmail.com']);
    const t = await events.tallyForEvent(event);
    assert.deepEqual(t.rows.map((r) => r.player.name).sort(), ['Ann', 'Ben']);
    assert.deepEqual(t.notInvited.map((r) => r.player.name).sort(), ['Cal', 'Dee']);
    assert.equal(t.unanswered, 2);
    assert.equal(await events.countUninvited(event.id), 0, 'nobody selected is waiting for an invite');
  });

  it('a player who was not invited cannot RSVP', async () => {
    await assert.rejects(
      () => events.saveEventRsvp(c.id, ev.id, { status: 'yes', now: NOW }),
      /not on the invite list/
    );
    await assert.rejects(() => events.resendEventInvite(ev.id, c.id, { now: NOW }), /not on the invite list/);
  });

  it('sends the reminder, change notice and cancellation only to selected invitees who were emailed', async () => {
    await events.saveEventRsvp(a.id, ev.id, { status: 'yes', now: NOW });
    const upd = await events.updateEvent(
      ev.id,
      { ...EVENT, title: 'Pick Dinner', event_date: '2026-06-18', rsvp_deadline: '2026-06-17', start_time: '19:00' },
      { notifyChange: true, now: NOW }
    );
    assert.equal(upd.notified.count, 2);
    assert.deepEqual((await forEvent('event_update', ev.id)).map((p) => p.to).sort(), ['ann.pick@gmail.com', 'ben.pick@gmail.com']);

    // Reminder day: 2026-06-16 (2 days before) vs day before deadline 2026-06-16.
    const rem = await events.runEventReminderJob(phx('2026-06-16T10:00'));
    assert.ok(rem.sent >= 1);
    assert.deepEqual((await forEvent('event_reminder', ev.id)).map((p) => p.to).sort(), ['ann.pick@gmail.com', 'ben.pick@gmail.com']);

    const cancel = await events.cancelEvent(ev.id, { now: NOW });
    assert.equal(cancel.count, 2);
    assert.deepEqual((await forEvent('event_cancel', ev.id)).map((p) => p.to).sort(), ['ann.pick@gmail.com', 'ben.pick@gmail.com']);
  });

  it('adds someone later and sends them the invite; removes people with or without an emailed invite', async () => {
    const { event } = await events.createEvent(
      { ...EVENT, title: 'Later Dinner', event_date: '2026-07-16', rsvp_deadline: '2026-07-15' },
      { sendInvites: true, inviteeIds: [a.id], now: NOW }
    );
    const added = await events.addInvitee(event.id, c.id, { now: NOW });
    assert.equal(added.player.id, c.id);
    await assert.rejects(() => events.addInvitee(event.id, c.id, { now: NOW }), /already on the invite list/);
    let t = await events.tallyForEvent(event);
    const cal = t.rows.find((r) => r.player.name === 'Cal');
    assert.ok(cal);
    assert.equal(cal.invited, false, 'added but not emailed yet');
    assert.equal(await events.countUninvited(event.id), 1);

    const sentLater = await events.sendEventInvites(event.id, { now: NOW });
    assert.equal(sentLater.count, 1);
    const inviteTos = (await forEvent('event_invite', event.id)).map((p) => p.to).sort();
    assert.deepEqual(inviteTos, ['ann.pick@gmail.com', 'cal.pick@gmail.com']);

    // Ben was never emailed: remove quietly.
    await events.addInvitee(event.id, b.id, { now: NOW });
    const rmBen = await events.removeInvitee(event.id, b.id, { now: NOW });
    assert.equal(rmBen.wasEmailed, false);
    // Cal was emailed: removal allowed, flagged as emailed, sends nothing.
    const before = (await emailLogs('event_')).length;
    const rmCal = await events.removeInvitee(event.id, c.id, { now: NOW });
    assert.equal(rmCal.wasEmailed, true);
    assert.equal((await emailLogs('event_')).length, before, 'removing sends no email');

    t = await events.tallyForEvent(event);
    assert.deepEqual(t.rows.map((r) => r.player.name), ['Ann']);
    assert.ok(t.notInvited.some((r) => r.player.name === 'Cal'));

    const cancel = await events.cancelEvent(event.id, { now: NOW });
    assert.equal(cancel.count, 1);
    assert.deepEqual((await forEvent('event_cancel', event.id)).map((p) => p.to), ['ann.pick@gmail.com']);
  });

  it('selecting nobody sends nothing, and editing the list changes who gets later emails', async () => {
    const { event, invites } = await events.createEvent(
      { ...EVENT, title: 'Nobody Dinner', event_date: '2026-08-13', rsvp_deadline: '2026-08-12' },
      { sendInvites: true, inviteeIds: [], now: NOW }
    );
    assert.equal(invites.count, 0);
    await events.updateEvent(
      event.id,
      { ...EVENT, title: 'Nobody Dinner', event_date: '2026-08-13', rsvp_deadline: '2026-08-12' },
      { inviteeIds: [d.id], now: NOW }
    );
    const res = await events.sendEventInvites(event.id, { now: NOW });
    assert.equal(res.count, 1);
    assert.deepEqual((await forEvent('event_invite', event.id)).map((p) => p.to), ['dee.pick@gmail.com']);
  });

  it('events created before invitee selection still include every active player with an email', async () => {
    const { event } = await events.createEvent(
      { ...EVENT, title: 'Legacy Dinner', event_date: '2026-09-10', rsvp_deadline: '2026-09-09' },
      { sendInvites: false, now: NOW }
    );
    assert.equal(Number(event.invitees_customized), 0);
    assert.equal((await events.inviteeList(event)).length, 4);
  });

  it('venue wording replaces location and restaurant', async () => {
    const built = mail.eventInvite({
      title: 'X', whenShort: 'Thu Jan 15, 6:30 PM', dateLabel: 'd', timeLabel: 't', location: 'Somewhere',
    });
    assert.match(built.text, /Venue: Somewhere/);
    assert.doesNotMatch(built.text + built.html, /Where:|Location|restaurant/i);
  });
});

describe('special events: invitee checklist over HTTP', () => {
  const admin = new Client();
  let p1;
  let p2;
  let p3;
  let eventId;

  before(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    await openTestDatabase();
    require('../src/config').config.adminPassword = 'test-password-123';
    await seed();
    await getDb().run("UPDATE players SET active = 0 WHERE email LIKE '%@example.com'");
    p1 = await svc.createPlayer({ name: 'Pat', email: 'pat.http@gmail.com' });
    p2 = await svc.createPlayer({ name: 'Quinn', email: 'quinn.http@gmail.com' });
    p3 = await svc.createPlayer({ name: 'Rob', email: 'rob.http@gmail.com' });
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port;
    const page = await admin.get('/login');
    await admin.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await closeTestDatabase();
  });

  it('shows the checklist, all checked, with Select all / Select none and a Venue field', async () => {
    const page = await admin.get('/events/new');
    assert.equal(page.res.status, 200);
    assert.match(page.text, /Who to invite/);
    assert.match(page.text, /id="invitee-select-all"/);
    assert.match(page.text, /id="invitee-select-none"/);
    const boxes = page.text.match(/<input type="checkbox" name="invitee_ids"[^>]*>/g) || [];
    assert.equal(boxes.length, 3);
    assert.ok(boxes.every((b) => / checked/.test(b)));
    assert.match(page.text, /<label class="field">Venue/);
    assert.match(page.text, /Venue name or someone's home/);
    assert.doesNotMatch(page.text, /restaurant/i);
  });

  it('creates with a subset selected and emails only them', async () => {
    const page = await admin.get('/events/new');
    const { res } = await admin.post('/events', {
      _csrf: csrfFrom(page.text),
      title: 'Subset Dinner',
      event_date: '2099-07-16',
      start_time: '18:30',
      location: 'Quinn\'s house',
      notes: '',
      rsvp_deadline: '',
      invitees_present: '1',
      invitee_ids: [String(p1.id), String(p2.id)],
      send_invites: '1',
    });
    assert.match(res.headers.get('location'), /^\/events\/\d+$/);
    eventId = Number(res.headers.get('location').split('/').pop());
    const sent = (await emailLogs('event_invite')).filter((p) => p.meta.eventId === eventId).map((p) => p.to).sort();
    assert.deepEqual(sent, ['pat.http@gmail.com', 'quinn.http@gmail.com']);
    const detail = await admin.get('/events/' + eventId);
    assert.match(detail.text, /<strong>Venue:<\/strong> Quinn&#39;s house/);
    assert.match(detail.text, /id="not-invited"/);
    assert.match(detail.text, /Rob/);
    assert.match(detail.text, /Add &amp; send invite/);
    assert.doesNotMatch(detail.text, /restaurant/i);
  });

  it('keeps the selection when the form is redisplayed after an error', async () => {
    const page = await admin.get('/events/new');
    const { res } = await admin.post('/events', {
      _csrf: csrfFrom(page.text),
      title: 'Bad',
      event_date: '2099-07-16',
      start_time: '18:30',
      location: '',
      invitees_present: '1',
      invitee_ids: String(p3.id),
    });
    const loc = res.headers.get('location');
    assert.match(loc, /^\/events\/new\?/);
    const again = await admin.get(loc);
    assert.match(again.text, /Add a venue/);
    const boxes = again.text.match(/<input type="checkbox" name="invitee_ids"[^>]*>/g) || [];
    const checked = boxes.filter((b) => / checked/.test(b));
    assert.equal(checked.length, 1);
    assert.match(checked[0], new RegExp('value="' + p3.id + '"'));
  });

  it('adds someone later with the invite, and removes invitees', async () => {
    let page = await admin.get('/events/' + eventId);
    let before = (await emailLogs('event_invite')).length;
    let { res } = await admin.post('/events/' + eventId + '/invitees/add', {
      _csrf: csrfFrom(page.text), player_id: String(p3.id), send_invite: '1',
    });
    assert.equal(res.status, 302);
    assert.equal((await emailLogs('event_invite')).length, before + 1);
    page = await admin.get('/events/' + eventId);
    assert.match(page.text, /Rob was added and sent the invite/);
    assert.doesNotMatch(page.text, /id="not-invited"/);
    assert.equal((await events.inviteeList(await events.getEvent(eventId))).length, 3);

    // Remove Rob (emailed): the form carries a confirm dialog.
    assert.match(page.text, /Rob was already emailed the invite\. Remove them/);
    ({ res } = await admin.post('/events/' + eventId + '/invitees/remove/' + p3.id, { _csrf: csrfFrom(page.text) }));
    assert.equal(res.status, 302);
    const names = (await events.inviteeList(await events.getEvent(eventId))).map((p) => p.name).sort();
    assert.deepEqual(names, ['Pat', 'Quinn']);
  });

  it('edit form shows the current selection and can change it', async () => {
    let page = await admin.get('/events/' + eventId + '/edit');
    const boxes = page.text.match(/<input type="checkbox" name="invitee_ids"[^>]*>/g) || [];
    assert.equal(boxes.length, 3);
    assert.equal(boxes.filter((b) => / checked/.test(b)).length, 2);
    const pat = boxes.find((b) => b.includes('value="' + p1.id + '"'));
    assert.match(pat, /data-emailed="1"/);
    const { res } = await admin.post('/events/' + eventId, {
      _csrf: csrfFrom(page.text),
      title: 'Subset Dinner',
      event_date: '2099-07-16',
      start_time: '18:30',
      location: 'Quinn\'s house',
      notes: '',
      rsvp_deadline: '',
      invitees_present: '1',
      invitee_ids: String(p1.id),
    });
    assert.equal(res.status, 302);
    const names = (await events.inviteeList(await events.getEvent(eventId))).map((p) => p.name);
    assert.deepEqual(names, ['Pat']);
  });

  it('a non-invited player sees that they are not on the list and cannot answer', async () => {
    const player = new Client();
    const url = '/rsvp/' + p2.rsvp_token + '/event/' + eventId;
    const tap = await player.get(url + '?choice=yes');
    assert.equal(tap.res.status, 200);
    assert.match(tap.text, /not on the invite list/);
    assert.equal(await events.getEventRsvp(p2.id, eventId), undefined, 'one-tap link does not record an answer');
    const page = await player.get(url);
    assert.match(page.text, /not on the invite list/);
    assert.doesNotMatch(page.text, /id="rsvp-form"/);
    const whos = await player.get(url + '/whos');
    assert.equal(whos.res.status, 302);
  });
});
