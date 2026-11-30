'use strict';

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getDb } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const notify = require('../src/notify');
const mail = require('../src/email-templates');
const svc = require('../src/services');
const jobs = require('../src/jobs');
const { todayISO, addDaysISO, upcomingMondayOnOrAfter, weekdayUTC } = require('../src/dates');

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

function mockFetch(impl) {
  const calls = [];
  notify.setFetch(async (url, opts) => {
    calls.push({ url, opts });
    return impl(url, opts, calls);
  });
  return calls;
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  };
}

describe('email templates', () => {
  it('builds invite HTML and text with Yes/No/Maybe links, date, time, and venue', () => {
    const built = mail.invite({
      groupName: 'Poker Group',
      dateLabel: 'Monday, November 30, 2026',
      startLabel: '7:30 PM',
      endLabel: '10:00 PM',
      venue: "Eric's house",
      rsvpUrl: 'https://rsvp.example/rsvp/tok',
      yesUrl: 'https://rsvp.example/rsvp/tok?choice=yes',
      noUrl: 'https://rsvp.example/rsvp/tok?choice=no',
      maybeUrl: 'https://rsvp.example/rsvp/tok?choice=maybe',
    });
    assert.match(built.subject, /you're invited for Monday, November 30, 2026/);
    assert.match(built.text, /7:30 PM–10:00 PM/);
    assert.match(built.text, /Eric's house/);
    assert.match(built.text, /Yes: https:\/\/rsvp\.example\/rsvp\/tok\?choice=yes/);
    assert.match(built.html, /choice=yes/);
    assert.match(built.html, />Yes</);
    assert.match(built.html, />No</);
    assert.match(built.html, />Maybe</);
    assert.match(built.html, /Eric&#39;s house/);
  });

  it('includes public group messages in reminder and game-day summary', () => {
    const reminder = mail.reminder({
      groupName: 'Poker Group',
      dateLabel: 'Monday, November 30, 2026',
      startLabel: '7:30 PM',
      endLabel: '10:00 PM',
      venue: "Eric's house",
      publicMessages: ['Mike: Bringing chips'],
      yesUrl: 'https://x/y?choice=yes',
      noUrl: 'https://x/y?choice=no',
      maybeUrl: 'https://x/y?choice=maybe',
    });
    assert.match(reminder.text, /Bringing chips/);
    assert.match(reminder.html, /Bringing chips/);
    const summary = mail.gameDaySummary({
      groupName: 'Poker Group',
      dateLabel: 'Monday, November 30, 2026',
      startLabel: '7:30 PM',
      endLabel: '10:00 PM',
      venue: "Eric's house",
      yesPeople: 6,
      minimum: 5,
      coming: ['Eric', 'Mike +1'],
      publicMessages: ['Mike: Bringing chips'],
      whosUrl: 'https://x/y/whos',
    });
    assert.match(summary.text, /Who's in/);
    assert.match(summary.text, /Mike \+1/);
    assert.match(summary.html, /Bringing chips/);
    assert.match(summary.html, /Who&#39;s playing/);
  });
});

describe('notify.sendEmail', () => {
  before(async () => {
    stashEnv();
    await openTestDatabase();
  });
  after(async () => {
    notify.setFetch();
    restoreEnv();
    await closeTestDatabase();
  });
  afterEach(() => {
    notify.setFetch();
    restoreEnv();
  });

  it('logs only by default and does not call fetch', async () => {
    setEnv({});
    const calls = mockFetch(() => jsonResponse(200, { id: 'should-not-run' }));
    const rec = await notify.sendEmail({
      to: 'real.player@gmail.com',
      subject: 'Hello',
      text: 'Body',
      html: '<p>Body</p>',
    });
    assert.equal(calls.length, 0);
    assert.equal(rec.provider, 'log');
    assert.equal(rec.delivered, false);
    assert.equal(rec.stub, true);
    assert.equal(rec.skipped, false);
    assert.equal(rec.to, 'real.player@gmail.com');
  });

  it('skips @example.com when sending with Resend and EMAIL_TEST_TO is unset', async () => {
    setEnv({
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_key',
      EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>',
    });
    const calls = mockFetch(() => jsonResponse(200, { id: 'should-not-run' }));
    const rec = await notify.sendEmail({
      to: 'mike@example.com',
      subject: 'Invite',
      text: 'Please RSVP',
    });
    assert.equal(calls.length, 0);
    assert.equal(rec.skipped, true);
    assert.match(rec.skipReason, /example\.com/);
    assert.equal(rec.delivered, false);
  });

  it('redirects every recipient to EMAIL_TEST_TO and prepends the original address to the subject', async () => {
    setEnv({
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_key',
      EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>',
      EMAIL_REPLY_TO: 'eric@myfavoritehand.com',
      EMAIL_TEST_TO: 'eric.test@myfavoritehand.com',
    });
    const calls = mockFetch(() => jsonResponse(200, { id: 'email_123' }));
    const rec = await notify.sendEmail({
      to: 'mike@example.com',
      subject: 'You\'re invited',
      text: 'RSVP',
      html: '<p>RSVP</p>',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, notify.RESEND_URL);
    const opts = calls[0].opts;
    assert.equal(opts.method, 'POST');
    assert.equal(opts.headers.Authorization, 'Bearer re_test_key');
    const body = JSON.parse(opts.body);
    assert.deepEqual(body.to, ['eric.test@myfavoritehand.com']);
    assert.equal(body.from, 'Poker Group <rsvp@myfavoritehand.com>');
    assert.equal(body.reply_to, 'eric@myfavoritehand.com');
    assert.equal(body.subject, '[TEST -> mike@example.com] You\'re invited');
    assert.equal(body.text, 'RSVP');
    assert.equal(body.html, '<p>RSVP</p>');
    assert.equal(rec.delivered, true);
    assert.equal(rec.resendId, 'email_123');
    assert.equal(rec.redirected, true);
    assert.doesNotMatch(JSON.stringify(rec), /re_test_key/);
    assert.doesNotMatch(opts.body, /re_test_key/);
  });

  it('returns the exact Resend error when the API rejects the message', async () => {
    setEnv({
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_key',
      EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>',
    });
    mockFetch(() => jsonResponse(403, { statusCode: 403, name: 'validation_error', message: 'domain is not verified' }));
    const rec = await notify.sendEmail({
      to: 'real.player@gmail.com',
      subject: 'Hello',
      text: 'Body',
    });
    assert.equal(rec.delivered, false);
    assert.equal(rec.error, 'domain is not verified');
    assert.equal(rec.status, 403);
  });

  it('fails clearly when Resend is selected but the API key or from address is missing', async () => {
    setEnv({ EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>' });
    const calls = mockFetch(() => jsonResponse(200, { id: 'nope' }));
    const rec = await notify.sendEmail({ to: 'real.player@gmail.com', subject: 'Hi', text: 'Hi' });
    assert.equal(calls.length, 0);
    assert.equal(rec.delivered, false);
    assert.match(rec.error, /RESEND_API_KEY/);
  });
});

describe('job idempotency and test email', () => {
  before(async () => {
    stashEnv();
    setEnv({});
    await openTestDatabase();
    await seed();
  });
  after(async () => {
    notify.setFetch();
    restoreEnv();
    jobs.lastRunKey.invite = '';
    jobs.lastRunKey.reminder = '';
    jobs.lastRunKey.auto_cancel = '';
    jobs.lastRunKey.game_day_summary = '';
    await closeTestDatabase();
  });
  afterEach(() => {
    notify.setFetch();
    setEnv({});
  });

  it('sends an invite once per game, even after a scheduler restart', async () => {
    const game = await svc.nextScheduledGame();
    assert.ok(game);
    const first = await svc.runInviteJob();
    assert.equal(first.ok, true);
    assert.equal(first.skipped, undefined);
    assert.ok(first.count >= 7);
    const afterFirst = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const inviteMails = afterFirst.filter((l) => String(l.payload).includes('"kind": "invite"'));
    assert.equal(inviteMails.length, first.count);

    const second = await svc.runInviteJob();
    assert.equal(second.ok, true);
    assert.equal(second.skipped, true);
    const afterSecond = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const inviteMails2 = afterSecond.filter((l) => String(l.payload).includes('"kind": "invite"'));
    assert.equal(inviteMails2.length, inviteMails.length);

    const forced = await svc.runInviteJob(new Date(), { force: true });
    assert.equal(forced.ok, true);
    assert.ok(!forced.skipped);
    const afterForce = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const inviteMails3 = afterForce.filter((l) => String(l.payload).includes('"kind": "invite"'));
    assert.equal(inviteMails3.length, inviteMails.length * 2);
  });

  it('does not double-send when the job ticker runs again after lastRunKey is cleared', async () => {
    const monday = upcomingMondayOnOrAfter(todayISO());
    const friday = addDaysISO(monday, -3);
    assert.equal(weekdayUTC(friday), 5);
    const now = new Date(friday + 'T10:05:00-07:00');
    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    jobs.lastRunKey.invite = '';
    await jobs.tick(now);
    await jobs.tick(now);
    jobs.lastRunKey.invite = '';
    await jobs.tick(now);
    const after = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const newInvites = after.filter((l) => !before.some((b) => b.id === l.id) && String(l.payload).includes('"kind": "invite"'));
    // Already sent for this game in the previous test, so restart ticks should add none.
    assert.equal(newInvites.length, 0);
    assert.ok(await svc.jobRunExists('invite', (await svc.nextScheduledGame(friday)).id));
  });

  it('sendTestEmail reports a Resend failure clearly and a log-only success', async () => {
    setEnv({});
    const logged = await notify.sendTestEmail('real.player@gmail.com');
    assert.equal(logged.ok, true);
    assert.equal(logged.loggedOnly, true);
    assert.match(logged.message, /EMAIL_PROVIDER=resend/);

    const skipped = await notify.sendTestEmail('eric@example.com');
    assert.equal(skipped.ok, false);
    assert.equal(skipped.skipped, true);
    assert.match(skipped.error, /example\.com/);

    setEnv({
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_key',
      EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>',
    });
    mockFetch(() => jsonResponse(422, { message: 'The myfavoritehand.com domain is not verified.' }));
    const failed = await notify.sendTestEmail('eric@myfavoritehand.com');
    assert.equal(failed.ok, false);
    assert.match(failed.error, /domain is not verified/);
  });
});
