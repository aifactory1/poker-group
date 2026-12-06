'use strict';

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { getDb } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const svc = require('../src/services');

function later(ms) {
  return new Date(Date.now() + ms);
}

function quietNow() {
  return later(svc.MESSAGE_NOTIFY_QUIET_MS + 1000);
}

function earlyNow() {
  return later(svc.MESSAGE_NOTIFY_QUIET_MS - 5000);
}

async function privateLogsSince(beforeIds) {
  const rows = await getDb().all("SELECT * FROM job_logs WHERE job_type IN ('email', 'organizer_message')");
  return rows.filter((l) => !beforeIds.has(l.id));
}

async function logIds() {
  const rows = await getDb().all('SELECT id FROM job_logs');
  return new Set(rows.map((l) => l.id));
}

function privateEmails(logs) {
  return logs.filter((l) => l.job_type === 'email' && String(l.payload).includes('private_message'));
}

function organizerLogs(logs) {
  return logs.filter((l) => l.job_type === 'organizer_message');
}

describe('private message notify debounce', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_PASSWORD = 'test-password-123';
    await openTestDatabase();
    await seed();
  });

  after(async () => {
    await closeTestDatabase();
  });

  let game;
  let player;

  beforeEach(async () => {
    game = await svc.nextScheduledGame();
    assert.ok(game);
    if (game.status !== 'scheduled') {
      game = await svc.restoreGame(game.game_date);
    }
    player = await svc.createPlayer({
      name: 'Alan M',
      email: 'alan-notify-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '@example.com',
    });
    await getDb().run('UPDATE rsvps SET message_notify_pending_at = NULL');
  });

  it('sends nothing before the 2-minute quiet period', async () => {
    const before = await logIds();
    await svc.saveRsvp(player.id, game.id, {
      status: 'yes',
      party_size: 1,
      message: 'Is this site by Eric?',
      message_visibility: 'organizer',
    });
    const rsvp = await svc.getRsvp(player.id, game.id);
    assert.ok(rsvp.message_notify_pending_at);

    const early = await svc.runPendingMessageNotifyJob(earlyNow());
    assert.equal(early.sent, 0);
    const still = await svc.getRsvp(player.id, game.id);
    assert.ok(still.message_notify_pending_at);
    assert.equal((await privateLogsSince(before)).length, 0);
  });

  it('rapid successive edits produce exactly one email after the quiet period', async () => {
    const before = await logIds();
    const prefixes = [
      'Is my',
      'Is my assumption',
      'Is my assumption that this site was created by Eric accurate?',
    ];
    for (const message of prefixes) {
      await svc.saveRsvp(player.id, game.id, {
        status: 'yes',
        party_size: 1,
        message,
        message_visibility: 'organizer',
      });
    }
    assert.equal((await privateLogsSince(before)).length, 0);

    const early = await svc.runPendingMessageNotifyJob(earlyNow());
    assert.equal(early.sent, 0);
    assert.equal((await privateLogsSince(before)).length, 0);

    const flushed = await svc.runPendingMessageNotifyJob(quietNow());
    assert.equal(flushed.sent, 1);
    const logs = await privateLogsSince(before);
    const emails = privateEmails(logs);
    const notes = organizerLogs(logs);
    assert.equal(emails.length, 1);
    assert.equal(notes.length, 1);
    assert.match(String(emails[0].payload), /Is my assumption that this site was created by Eric accurate\?/);
    assert.match(String(notes[0].payload), /Is my assumption that this site was created by Eric accurate\?/);
    assert.ok(!String(emails[0].payload).includes('"message": "Is my"'));
    const after = await svc.getRsvp(player.id, game.id);
    assert.equal(after.message_notify_pending_at, null);

    const again = await svc.runPendingMessageNotifyJob(quietNow());
    assert.equal(again.sent, 0);
    assert.equal(privateEmails(await privateLogsSince(before)).length, 1);
  });

  it('an edit after sending produces one more email once it settles', async () => {
    const before = await logIds();
    await svc.saveRsvp(player.id, game.id, {
      status: 'yes',
      party_size: 1,
      message: 'First finished note',
      message_visibility: 'organizer',
    });
    assert.equal((await svc.runPendingMessageNotifyJob(quietNow())).sent, 1);
    const afterFirst = await privateLogsSince(before);
    assert.equal(privateEmails(afterFirst).length, 1);
    assert.match(String(organizerLogs(afterFirst)[0].payload), /First finished note/);

    await svc.saveRsvp(player.id, game.id, {
      status: 'yes',
      party_size: 1,
      message: 'Updated after the first email',
      message_visibility: 'organizer',
    });
    const mid = await privateLogsSince(before);
    assert.equal(privateEmails(mid).length, 1);
    assert.equal((await svc.runPendingMessageNotifyJob(earlyNow())).sent, 0);
    assert.equal(privateEmails(await privateLogsSince(before)).length, 1);

    assert.equal((await svc.runPendingMessageNotifyJob(quietNow())).sent, 1);
    const afterSecond = await privateLogsSince(before);
    const emails = privateEmails(afterSecond);
    const notes = organizerLogs(afterSecond);
    assert.equal(emails.length, 2);
    assert.equal(notes.length, 2);
    assert.match(String(notes[1].payload), /Updated after the first email/);
  });

  it('a cleared message sends nothing', async () => {
    const before = await logIds();
    await svc.saveRsvp(player.id, game.id, {
      status: 'yes',
      party_size: 1,
      message: 'Please ignore this, I will delete it',
      message_visibility: 'organizer',
    });
    await svc.saveRsvp(player.id, game.id, {
      status: 'yes',
      party_size: 1,
      message: '',
      message_visibility: 'organizer',
    });
    const rsvp = await svc.getRsvp(player.id, game.id);
    assert.equal(rsvp.message, '');
    assert.equal(rsvp.message_notify_pending_at, null);
    assert.equal((await svc.runPendingMessageNotifyJob(quietNow())).sent, 0);
    assert.equal((await privateLogsSince(before)).length, 0);
  });

  it('switching a pending message to group-visible sends nothing', async () => {
    const before = await logIds();
    await svc.saveRsvp(player.id, game.id, {
      status: 'maybe',
      party_size: 1,
      message: 'Might be late, telling everyone',
      message_visibility: 'organizer',
    });
    await svc.saveRsvp(player.id, game.id, {
      status: 'maybe',
      party_size: 1,
      message: 'Might be late, telling everyone',
      message_visibility: 'group',
    });
    const rsvp = await svc.getRsvp(player.id, game.id);
    assert.equal(rsvp.message_visibility, 'group');
    assert.equal(rsvp.message_notify_pending_at, null);
    assert.equal((await svc.runPendingMessageNotifyJob(quietNow())).sent, 0);
    assert.equal((await privateLogsSince(before)).length, 0);
  });

  it('sets Reply-To to the player email so the organizer can answer them directly', async () => {
    const before = await logIds();
    await svc.saveRsvp(player.id, game.id, {
      status: 'yes',
      party_size: 1,
      message: 'Is this site by Eric?',
      message_visibility: 'organizer',
    });
    assert.equal((await svc.runPendingMessageNotifyJob(quietNow())).sent, 1);
    const emails = privateEmails(await privateLogsSince(before));
    assert.equal(emails.length, 1);
    const payload = JSON.parse(emails[0].payload);
    assert.equal(payload.replyTo, player.email);
    assert.match(payload.text, /Reply to this email to answer Alan M directly\./);
    assert.match(payload.html, /Reply to this email to answer Alan M directly\./);
  });

  it('falls back to the default Reply-To when the player has no email', async () => {
    const prevReplyTo = process.env.EMAIL_REPLY_TO;
    process.env.EMAIL_REPLY_TO = 'ericwald@gmail.com';
    try {
      await getDb().run('UPDATE players SET email = ? WHERE id = ?', ['', player.id]);
      const before = await logIds();
      await svc.saveRsvp(player.id, game.id, {
        status: 'yes',
        party_size: 1,
        message: 'Please call me instead',
        message_visibility: 'organizer',
      });
      assert.equal((await svc.runPendingMessageNotifyJob(quietNow())).sent, 1);
      const emails = privateEmails(await privateLogsSince(before));
      assert.equal(emails.length, 1);
      const payload = JSON.parse(emails[0].payload);
      assert.equal(payload.replyTo, 'ericwald@gmail.com');
      assert.doesNotMatch(payload.text, /Reply to this email/);
      assert.doesNotMatch(payload.html || '', /Reply to this email/);
    } finally {
      if (prevReplyTo === undefined) delete process.env.EMAIL_REPLY_TO;
      else process.env.EMAIL_REPLY_TO = prevReplyTo;
    }
  });

});
