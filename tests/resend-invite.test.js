'use strict';

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getDb } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const notify = require('../src/notify');
const mail = require('../src/email-templates');
const svc = require('../src/services');
const { formatNiceDate, formatTime12 } = require('../src/dates');

const ENV_KEYS = ['EMAIL_PROVIDER', 'RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_REPLY_TO', 'EMAIL_TEST_TO'];
const savedEnv = {};

function stashEnv() {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
}

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function setEnv(values) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get() { return null; } },
    async text() { return JSON.stringify(body); },
  };
}

async function expectedInvite(player, game) {
  const settings = await svc.getSettings();
  const location = await svc.resolveLocation(game, settings);
  return mail.invite({
    groupName: settings.group_name,
    dateLabel: formatNiceDate(game.game_date),
    startLabel: formatTime12(game.start_time),
    endLabel: formatTime12(game.end_time),
    venue: location.name,
    address: location.address,
    phone: location.phone,
    ...svc.rsvpChoiceUrls(player),
  });
}

describe('resend invite to a specific player', () => {
  before(async () => {
    stashEnv();
    setEnv({});
    await openTestDatabase();
    await seed();
  });

  after(async () => {
    notify.setFetch();
    restoreEnv();
    await closeTestDatabase();
  });

  afterEach(() => {
    notify.setFetch();
    setEnv({});
  });

  it('sends only that player this week\'s invite and logs it', async () => {
    const player = await svc.createPlayer({
      name: 'Riley',
      email: 'riley.resend@gmail.com',
    });
    const game = await svc.nextPlayerFacingGame();
    assert.ok(game);
    assert.equal(game.status, 'scheduled');
    const claimedBefore = await svc.jobRunExists('invite', game.id);
    const emailsBefore = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const built = await expectedInvite(player, game);

    const result = await svc.resendInviteToPlayer(player.id);
    assert.equal(result.ok, true);
    assert.equal(result.player.id, player.id);
    assert.equal(result.game.id, game.id);

    const emails = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email' ORDER BY id");
    const newEmails = emails.filter((row) => !emailsBefore.some((b) => b.id === row.id));
    assert.equal(newEmails.length, 1);
    const payload = JSON.parse(newEmails[0].payload);
    assert.equal(payload.to, 'riley.resend@gmail.com');
    assert.equal(payload.subject, built.subject);
    assert.equal(payload.text, built.text);
    assert.equal(payload.meta.kind, 'invite');
    assert.equal(payload.meta.gameId, game.id);
    assert.equal(payload.meta.playerId, player.id);
    assert.ok(payload.text.includes(svc.rsvpUrl(player)));

    const resendLogs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'invite_resend' ORDER BY id");
    assert.equal(resendLogs.length, 1);
    const last = JSON.parse(resendLogs[0].payload);
    assert.equal(last.playerId, player.id);
    assert.equal(last.gameId, game.id);
    assert.equal(last.to, 'riley.resend@gmail.com');
    assert.equal(last.sent, 1);
    assert.equal(last.failed, 0);

    assert.equal(await svc.jobRunExists('invite', game.id), claimedBefore);
    const rsvp = await svc.getRsvp(player.id, game.id);
    assert.equal(rsvp, undefined);
  });

  it('refuses when there is no upcoming game', async () => {
    await getDb().run("UPDATE game_nights SET status = 'skipped'");
    const player = await svc.getPlayerByEmail('riley.resend@gmail.com');
    await assert.rejects(
      () => svc.resendInviteToPlayer(player.id),
      /no upcoming game/i
    );
    const first = await getDb().get('SELECT game_date FROM game_nights ORDER BY game_date ASC LIMIT 1');
    if (first) await svc.restoreGame(first.game_date);
  });

  it('refuses when the player has no email', async () => {
    const game = await svc.nextPlayerFacingGame();
    assert.ok(game);
    assert.equal(game.status, 'scheduled');
    const player = await svc.createPlayer({
      name: 'No Mail',
      email: 'nomail.resend@gmail.com',
    });
    await getDb().run('UPDATE players SET email = ? WHERE id = ?', ['', player.id]);
    const emailsBefore = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    await assert.rejects(
      () => svc.resendInviteToPlayer(player.id),
      /no email address/
    );
    const emailsAfter = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    assert.equal(emailsAfter.length, emailsBefore.length);
  });

  it('refuses an inactive player or a cancelled game, and surfaces a send failure', async () => {
    const inactive = await svc.createPlayer({
      name: 'Inactive Pat',
      email: 'inactive.pat@gmail.com',
      active: false,
    });
    await assert.rejects(
      () => svc.resendInviteToPlayer(inactive.id),
      /not an active player/
    );

    const player = await svc.createPlayer({
      name: 'Casey',
      email: 'casey.resend@gmail.com',
    });
    setEnv({
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_key',
      EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>',
    });
    notify.setFetch(async () => jsonResponse(422, { message: 'The myfavoritehand.com domain is not verified.' }));
    await assert.rejects(
      () => svc.resendInviteToPlayer(player.id),
      /domain is not verified/
    );
    notify.setFetch();
    setEnv({});

    const game = await svc.nextPlayerFacingGame();
    await svc.cancelGame(game.game_date, 'Testing cancel');
    await assert.rejects(
      () => svc.resendInviteToPlayer(player.id),
      /game is cancelled/i
    );
    await svc.restoreGame(game.game_date);
  });
});
