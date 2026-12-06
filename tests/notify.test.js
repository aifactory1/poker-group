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

function jsonResponse(status, body, headers = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers || {})) lower[String(k).toLowerCase()] = String(v);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return lower[String(name).toLowerCase()] ?? null;
      },
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function resendEnv(extra = {}) {
  setEnv({
    EMAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 're_test_key',
    EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>',
    ...extra,
  });
}

describe('email templates', () => {
  it('builds invite HTML and text with Yes/No/Maybe links, date, time, and venue', () => {
    const built = mail.invite({
      groupName: 'Poker Group',
      dateLabel: 'Monday, November 30, 2026',
      startLabel: '7:30 PM',
      endLabel: '10:00 PM',
      venue: "Eric's house",
      address: '123 Felt St',
      phone: '480-555-1212',
      rsvpUrl: 'https://rsvp.example/rsvp/tok',
      yesUrl: 'https://rsvp.example/rsvp/tok?choice=yes',
      noUrl: 'https://rsvp.example/rsvp/tok?choice=no',
      maybeUrl: 'https://rsvp.example/rsvp/tok?choice=maybe',
    });
    assert.match(built.subject, /you're invited for Monday, November 30, 2026/);
    assert.match(built.text, /7:30 PM–10:00 PM/);
    assert.match(built.text, /Where: Eric's house/);
    assert.match(built.text, /123 Felt St/);
    assert.match(built.text, /Phone: 480-555-1212/);
    assert.match(built.text, /Yes: https:\/\/rsvp\.example\/rsvp\/tok\?choice=yes/);
    assert.match(built.html, /choice=yes/);
    assert.match(built.html, />Yes</);
    assert.match(built.html, />No</);
    assert.match(built.html, />Maybe</);
    assert.match(built.html, /<strong>Where: Eric&#39;s house<\/strong>/);
    assert.match(built.html, /123 Felt St/);
    assert.match(built.html, /href="tel:\+14805551212"/);
    assert.match(built.html, />480-555-1212</);
    const withoutVenue = mail.invite({
      groupName: 'Poker Group',
      dateLabel: 'Monday, November 30, 2026',
      startLabel: '7:30 PM',
      endLabel: '10:00 PM',
      rsvpUrl: 'https://rsvp.example/rsvp/tok',
    });
    assert.doesNotMatch(withoutVenue.text, /Where:/);
    assert.doesNotMatch(withoutVenue.html, /Where:/);
  });

  it('includes public group messages in reminder and game-day summary', () => {
    const reminder = mail.reminder({
      groupName: 'Poker Group',
      dateLabel: 'Monday, November 30, 2026',
      startLabel: '7:30 PM',
      endLabel: '10:00 PM',
      venue: "Eric's house",
      address: '123 Felt St',
      phone: '480-555-1212',
      publicMessages: ['Mike: Bringing chips'],
      yesUrl: 'https://x/y?choice=yes',
      noUrl: 'https://x/y?choice=no',
      maybeUrl: 'https://x/y?choice=maybe',
    });
    assert.match(reminder.text, /Where: Eric's house/);
    assert.match(reminder.text, /Phone: 480-555-1212/);
    assert.match(reminder.html, /<strong>Where: Eric&#39;s house<\/strong>/);
    assert.match(reminder.html, /href="tel:\+14805551212"/);
    assert.match(reminder.text, /Bringing chips/);
    assert.match(reminder.html, /Bringing chips/);
    const summary = mail.gameDaySummary({
      groupName: 'Poker Group',
      dateLabel: 'Monday, November 30, 2026',
      startLabel: '7:30 PM',
      endLabel: '10:00 PM',
      venue: "Eric's house",
      address: '123 Felt St',
      phone: '480-555-1212',
      yesPeople: 6,
      minimum: 5,
      coming: ['Eric', 'Mike +1'],
      publicMessages: ['Mike: Bringing chips'],
      whosUrl: 'https://x/y/whos',
    });
    assert.match(summary.text, /Where: Eric's house/);
    assert.match(summary.text, /123 Felt St/);
    assert.match(summary.html, /<strong>Where: Eric&#39;s house<\/strong>/);
    assert.match(summary.html, /href="tel:\+14805551212"/);
    assert.match(summary.text, /Who's in/);
    assert.match(summary.text, /Mike \+1/);
    assert.match(summary.html, /Bringing chips/);
    assert.match(summary.html, /Who&#39;s playing/);
  });

  it('formats announcement body with paragraphs, bullets, headings, and escaped HTML', () => {
    const html = mail.formatAnnouncementHtml(
      'Hello there.\nSecond line of the same paragraph.\n\n' +
      'FEATURES:\n' +
      '- First item\n' +
      '* Second item\n' +
      '• Third item\n\n' +
      'PLAYER NOTES\n' +
      'Thanks <script>alert(1)</script> & "friends".'
    );
    assert.match(html, /<p style="[^"]*">Hello there\.<br>\nSecond line of the same paragraph\.<\/p>/);
    assert.match(html, /<p style="[^"]*font-weight:700[^"]*">FEATURES:<\/p>/);
    assert.match(html, /<ul style="[^"]*">/);
    assert.match(html, /<li style="[^"]*">First item<\/li>/);
    assert.match(html, /<li style="[^"]*">Second item<\/li>/);
    assert.match(html, /<li style="[^"]*">Third item<\/li>/);
    assert.match(html, /<p style="[^"]*font-weight:700[^"]*">PLAYER NOTES<\/p>/);
    assert.match(html, /Thanks &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;friends&quot;\./);
    assert.doesNotMatch(html, /<script>/);
    assert.doesNotMatch(html, /&lt;ul/);
  });

  it('does not treat mid-paragraph colons or mixed-case lines as headings', () => {
    const html = mail.formatAnnouncementHtml(
      'FEATURES for the host (me or temp host).\n' +
      'ie: Alan wants to have a game at his house.\n\n' +
      'Any questions? Just email or call me.'
    );
    assert.match(html, /<p style="[^"]*">FEATURES for the host \(me or temp host\)\.<br>\nie: Alan wants to have a game at his house\.<\/p>/);
    assert.match(html, /<p style="[^"]*">Any questions\? Just email or call me\.<\/p>/);
    assert.doesNotMatch(html, /font-weight:700[^"]*">FEATURES for the host/);
    assert.doesNotMatch(html, /font-weight:700[^"]*">ie:/);
  });

  it('renders a long announcement inside the white card with lists instead of one <p> blob', () => {
    const body =
      'Yes Gentlemen, no more Punchbowl. The email is legit and tapping the Yes No is safe.\n\n' +
      'FEATURES:\n' +
      '- Every Friday morning you get an email invite with your own personal RSVP link.\n' +
      "- There's no app, no login, no password and no ads. One tap answers Yes, No or Maybe.\n\n" +
      'FEATURES for the host (me or temp host).\n' +
      'ie: Alan wants to have a game at his house, I can switch the host to him and he can manage it easily).\n\n' +
      '- A dashboard shows the week at a glance: who\'s in, who\'s out, who\'s a maybe, and who hasn\'t answered.\n' +
      '- One-click data backup is built in.\n\n' +
      'Any questions? Just email or call me.';
    const built = mail.announcement({
      groupName: 'Monday Night Poker Group',
      subject: 'No more Punchbowl',
      body,
      dateLabel: 'Monday, December 7, 2026',
      startLabel: '7:30 PM',
      endLabel: '10:00 PM',
      venue: "Eric's house",
      address: '123 Felt St',
    });
    const cardOpen = built.html.indexOf('bgcolor="#fffef8"');
    const cardClose = built.html.indexOf('America/Phoenix');
    assert.ok(cardOpen !== -1 && cardClose !== -1 && cardOpen < cardClose);
    const card = built.html.slice(cardOpen, cardClose);
    assert.match(card, /Yes Gentlemen, no more Punchbowl/);
    assert.match(card, /<p style="[^"]*font-weight:700[^"]*">FEATURES:<\/p>/);
    assert.match(card, /<ul style="[^"]*">/);
    assert.match(card, /personal RSVP link/);
    assert.match(card, /One-click data backup is built in/);
    assert.match(card, /Any questions\? Just email or call me/);
    const firstPara = card.match(/<p[^>]*>Yes Gentlemen[\s\S]*?<\/p>/);
    assert.ok(firstPara, 'first paragraph should be its own <p>');
    assert.doesNotMatch(firstPara[0], /FEATURES:/);
    assert.doesNotMatch(firstPara[0], /<br>\s*<br>/);
    assert.match(built.text, /FEATURES:/);
    assert.match(built.text, /- Every Friday morning/);
    assert.match(built.text, /Monday, December 7, 2026/);
  });

  it('tells the organizer they can reply when a private message is answerable', () => {
    const withReply = mail.privateMessage({
      groupName: 'Poker Group',
      playerName: 'Alan M',
      dateLabel: 'Monday, December 7, 2026',
      message: 'Is this site by Eric?',
      canReply: true,
    });
    assert.match(withReply.subject, /message from Alan M/);
    assert.match(withReply.text, /Is this site by Eric\?/);
    assert.match(withReply.text, /Reply to this email to answer Alan M directly\./);
    assert.match(withReply.html, /Is this site by Eric\?/);
    assert.match(withReply.html, /Reply to this email to answer Alan M directly\./);

    const noReply = mail.privateMessage({
      groupName: 'Poker Group',
      playerName: 'Alan M',
      dateLabel: 'Monday, December 7, 2026',
      message: 'Is this site by Eric?',
    });
    assert.doesNotMatch(noReply.text, /Reply to this email/);
    assert.doesNotMatch(noReply.html, /Reply to this email/);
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
    notify.setPaceDelay(0);
    notify.setRetryDelays([0, 0, 0]);
    notify.resetPace();
    restoreEnv();
  });
  beforeEach(() => {
    notify.setPaceDelay(0);
    notify.setRetryDelays([0, 0, 0]);
    notify.resetPace();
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

  it('passes a per-message replyTo through to Resend', async () => {
    setEnv({
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_key',
      EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>',
      EMAIL_REPLY_TO: 'ericwald@gmail.com',
    });
    const calls = mockFetch(() => jsonResponse(200, { id: 'email_reply' }));
    const rec = await notify.sendEmail({
      to: 'ericwald@gmail.com',
      subject: 'Poker Group — message from Alan M',
      text: 'A note',
      replyTo: 'miklofskyalan@gmail.com',
    });
    assert.equal(calls.length, 1);
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.reply_to, 'miklofskyalan@gmail.com');
    assert.equal(rec.replyTo, 'miklofskyalan@gmail.com');
    assert.equal(rec.delivered, true);
  });

  it('falls back to EMAIL_REPLY_TO when replyTo is omitted or invalid', async () => {
    setEnv({
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_key',
      EMAIL_FROM: 'Poker Group <rsvp@myfavoritehand.com>',
      EMAIL_REPLY_TO: 'ericwald@gmail.com',
    });
    const calls = mockFetch(() => jsonResponse(200, { id: 'email_fallback' }));
    const omitted = await notify.sendEmail({
      to: 'real.player@gmail.com',
      subject: 'Invite',
      text: 'RSVP',
    });
    const invalid = await notify.sendEmail({
      to: 'real.player@gmail.com',
      subject: 'Invite',
      text: 'RSVP',
      replyTo: 'not-an-email',
    });
    assert.equal(calls.length, 2);
    assert.equal(JSON.parse(calls[0].opts.body).reply_to, 'ericwald@gmail.com');
    assert.equal(JSON.parse(calls[1].opts.body).reply_to, 'ericwald@gmail.com');
    assert.equal(omitted.replyTo, 'ericwald@gmail.com');
    assert.equal(invalid.replyTo, 'ericwald@gmail.com');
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
    jobs.lastRunKey.skipped_monday_ping = '';
    await closeTestDatabase();
  });
  afterEach(() => {
    notify.setFetch();
    notify.setPaceDelay(0);
    notify.setRetryDelays([0, 0, 0]);
    notify.resetPace();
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

describe('Resend pacing, retries, cancel delivery, and cancelled-game skips', () => {
  before(async () => {
    stashEnv();
    notify.setPaceDelay(0);
    notify.setRetryDelays([0, 0, 0]);
    notify.resetPace();
    await openTestDatabase();
    await seed();
  });
  after(async () => {
    notify.setFetch();
    notify.setPaceDelay(0);
    notify.setRetryDelays();
    notify.resetPace();
    restoreEnv();
    await closeTestDatabase();
  });
  afterEach(() => {
    notify.setFetch();
    notify.setPaceDelay(0);
    notify.setRetryDelays([0, 0, 0]);
    notify.resetPace();
    restoreEnv();
  });

  it('parses Retry-After as seconds or an HTTP date', () => {
    assert.equal(notify.parseRetryAfter('2'), 2000);
    assert.equal(notify.parseRetryAfter('0'), 0);
    assert.equal(notify.parseRetryAfter(''), null);
    const future = new Date(Date.now() + 1500).toUTCString();
    const ms = notify.parseRetryAfter(future);
    assert.ok(ms != null && ms >= 0 && ms <= 2000);
  });

  it('retries a 429 up to 3 times with backoff, then marks the email failed', async () => {
    resendEnv();
    const calls = mockFetch(() => jsonResponse(429, { message: 'Too Many Requests', statusCode: 429 }));
    const rec = await notify.sendEmail({ to: 'real.player@gmail.com', subject: 'Hello', text: 'Body' });
    assert.equal(calls.length, 4);
    assert.equal(rec.delivered, false);
    assert.equal(rec.attempts, 4);
    assert.match(rec.error, /Too Many Requests/);
    assert.equal(rec.status, 429);
  });

  it('succeeds after a 429 if a later retry is accepted', async () => {
    resendEnv();
    let n = 0;
    const calls = mockFetch(() => {
      n += 1;
      if (n === 1) return jsonResponse(429, { message: 'Too Many Requests' }, { 'Retry-After': '0' });
      return jsonResponse(200, { id: 'email_after_retry' });
    });
    const rec = await notify.sendEmail({ to: 'real.player@gmail.com', subject: 'Hello', text: 'Body' });
    assert.equal(calls.length, 2);
    assert.equal(rec.delivered, true);
    assert.equal(rec.resendId, 'email_after_retry');
    assert.equal(rec.attempts, 2);
  });

  it('retries a 503 and does not retry a 403', async () => {
    resendEnv();
    let n = 0;
    mockFetch(() => {
      n += 1;
      if (n === 1) return jsonResponse(503, { message: 'try again' });
      return jsonResponse(200, { id: 'email_after_503' });
    });
    const ok = await notify.sendEmail({ to: 'real.player@gmail.com', subject: 'Hi', text: 'Hi' });
    assert.equal(ok.delivered, true);
    assert.equal(ok.attempts, 2);

    notify.resetPace();
    const calls403 = mockFetch(() => jsonResponse(403, { message: 'domain is not verified' }));
    const bad = await notify.sendEmail({ to: 'other.player@gmail.com', subject: 'Hi', text: 'Hi' });
    assert.equal(calls403.length, 1);
    assert.equal(bad.delivered, false);
    assert.equal(bad.attempts, 1);
  });

  it('sends to multiple recipients one at a time and delivers every message', async () => {
    resendEnv();
    let inFlight = 0;
    let maxFlight = 0;
    const calls = mockFetch(async () => {
      inFlight += 1;
      if (inFlight > maxFlight) maxFlight = inFlight;
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return jsonResponse(200, { id: 'email_' + calls.length });
    });
    const recipients = ['a@gmail.com', 'b@gmail.com', 'c@gmail.com'];
    const records = [];
    for (const to of recipients) {
      records.push(await notify.sendEmail({ to, subject: 'Invite', text: 'RSVP' }));
    }
    assert.equal(calls.length, 3);
    assert.equal(maxFlight, 1);
    const counts = notify.deliveryCounts(records);
    assert.equal(counts.sent, 3);
    assert.equal(counts.failed, 0);
    assert.equal(notify.formatDelivery(counts), '3 sent');
  });

  it('sends cancel emails through Resend to every active player, honoring EMAIL_TEST_TO', async () => {
    resendEnv({ EMAIL_TEST_TO: 'eric.inbox@myfavoritehand.com' });
    const calls = mockFetch(() => jsonResponse(200, { id: 'cancel_ok' }));
    const players = await svc.listPlayers({ includeInactive: false });
    const date = addDaysISO(upcomingMondayOnOrAfter(todayISO()), 28);
    await svc.ensureGameNight(date);
    await svc.restoreGame(date);
    const cancelled = await svc.cancelUpcomingGame(date, { reason: 'Venue fell through', cancelledBy: 'Eric' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(calls.length, players.length);
    for (const call of calls) {
      const body = JSON.parse(call.opts.body);
      assert.deepEqual(body.to, ['eric.inbox@myfavoritehand.com']);
      assert.match(body.subject, /\[TEST -> .+\] Poker Group — game cancelled/);
      assert.match(body.text, /Venue fell through/);
      assert.match(body.html, /cancelled/i);
    }
    assert.equal(cancelled.delivery.sent, players.length);
    assert.equal(cancelled.delivery.failed, 0);
    const job = await getDb().get("SELECT * FROM job_logs WHERE job_type = 'cancel_game' ORDER BY id DESC LIMIT 1");
    assert.equal(JSON.parse(job.payload).sent, players.length);
    const line = notify.formatLogLine(job);
    assert.match(line.summary, /cancel_game/);
    assert.match(line.summary, /sent/);
    assert.doesNotMatch(line.payload, /<!DOCTYPE html/);
  });

  it('does not send next week\'s invite or reminder early when this Monday is skipped', async () => {
    setEnv({});
    const monday = '2027-03-22';
    const nextMonday = '2027-03-29';
    const skipped = await svc.ensureGameNight(monday);
    assert.equal(skipped.status, 'skipped');
    const following = await svc.ensureGameNight(nextMonday);
    if (following.status !== 'scheduled') await svc.restoreGame(nextMonday);

    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));

    const friday = new Date('2027-03-19T10:05:00-07:00');
    const invite = await svc.runInviteJob(friday);
    assert.equal(invite.ok, false);
    assert.match(invite.reason, /already skipped; no invite sent/);
    assert.equal(invite.game.game_date, monday);

    jobs.lastRunKey.invite = '';
    await jobs.tick(friday);
    await jobs.tick(friday);

    const sunday = new Date('2027-03-21T10:05:00-07:00');
    const reminder = await svc.runReminderJob(sunday);
    assert.equal(reminder.ok, false);
    assert.match(reminder.reason, /already skipped; no reminder sent/);
    assert.equal(reminder.game.game_date, monday);

    jobs.lastRunKey.reminder = '';
    await jobs.tick(sunday);

    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
    assert.equal(fresh.filter((p) => p.meta && (p.meta.kind === 'invite' || p.meta.kind === 'reminder')).length, 0);
    assert.ok(!fresh.some((p) => String(p.subject || '').includes('March 29')));
  });

  it('sends a Thursday skipped-Monday ping only to organizers, then stays idempotent', async () => {
    setEnv({});
    const monday = '2027-03-22';
    const skipped = await svc.ensureGameNight(monday);
    assert.equal(skipped.status, 'skipped');
    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));
    const thursday = new Date('2027-03-18T10:05:00-07:00');

    jobs.lastRunKey.skipped_monday_ping = '';
    await jobs.tick(new Date('2027-03-18T09:59:00-07:00'));
    let logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    assert.equal(logs.filter((l) => !beforeIds.has(l.id)).length, 0);

    const first = await svc.runSkippedMondayCheckJob(thursday);
    assert.equal(first.ok, true);
    assert.equal(first.sent, true);
    assert.ok(first.recipients.includes('eric@example.com'));
    assert.ok(!first.recipients.includes('mike@example.com'));
    assert.ok(!first.recipients.includes('dave@example.com'));
    assert.match(first.draft.subject, /No poker this Monday/);
    assert.match(first.draft.body, /off this Monday/);
    assert.match(first.draft.url, /\/announce\?/);
    assert.match(first.calendarUrl, /\/calendar\?year=2027&month=3&date=2027-03-22#cal-details/);

    logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    let fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].to, 'eric@example.com');
    assert.equal(fresh[0].meta && fresh[0].meta.kind, 'skipped_monday_ping');
    assert.match(fresh[0].subject, /No game scheduled for Mon, Mar 22/);
    assert.match(fresh[0].subject, /Purim/);
    assert.match(String(fresh[0].text), /\/announce\?/);
    assert.match(String(fresh[0].text), /audience=all/);
    assert.match(String(fresh[0].text), /\/calendar\?year=2027&month=3&date=2027-03-22#cal-details/);
    assert.match(String(fresh[0].html), /Send &quot;No game this Monday&quot; announcement/);
    assert.match(String(fresh[0].html), /Play anyway \(open on Calendar\)/);

    const again = await svc.runSkippedMondayCheckJob(thursday);
    assert.equal(again.ok, true);
    assert.equal(again.sent, false);
    assert.match(again.reason, /Already sent for this game/);
    logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    fresh = logs.filter((l) => !beforeIds.has(l.id));
    assert.equal(fresh.length, 1);

    jobs.lastRunKey.skipped_monday_ping = '';
    await jobs.tick(thursday);
    logs = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    assert.equal(logs.filter((l) => !beforeIds.has(l.id)).length, 1);

    const job = await getDb().get("SELECT * FROM job_logs WHERE job_type = 'skipped_monday_ping' ORDER BY id DESC LIMIT 1");
    assert.ok(job);
    assert.match(String(job.payload), /eric@example.com/);
  });

  it('does not send a Thursday skip ping when the upcoming Monday is scheduled', async () => {
    setEnv({});
    const monday = '2027-04-05';
    const night = await svc.ensureGameNight(monday);
    if (night.status !== 'scheduled') await svc.restoreGame(monday);
    const before = await getDb().all("SELECT id FROM job_logs WHERE job_type IN ('email', 'skipped_monday_ping')");
    const beforeIds = new Set(before.map((l) => l.id));
    const thursday = new Date('2027-04-01T10:05:00-07:00');
    const result = await svc.runSkippedMondayCheckJob(thursday);
    assert.equal(result.ok, true);
    assert.equal(result.sent, false);
    assert.match(result.reason, /not skipped/);
    jobs.lastRunKey.skipped_monday_ping = '';
    await jobs.tick(thursday);
    const logs = await getDb().all("SELECT * FROM job_logs WHERE job_type IN ('email', 'skipped_monday_ping')");
    assert.equal(logs.filter((l) => !beforeIds.has(l.id)).length, 0);
  });

  it('skips reminder, game-day summary, and auto-cancel when the game is already cancelled', async () => {
    setEnv({});
    const game = await svc.nextScheduledGame();
    assert.ok(game);
    await svc.cancelUpcomingGame(game.game_date, { reason: 'Need a week off', cancelledBy: 'Eric' });

    const reminder = await svc.runReminderJob(new Date(), { force: true });
    assert.equal(reminder.ok, false);
    assert.match(reminder.reason, /already cancelled; no reminder sent/);

    const summaryNow = await svc.runGameDaySummaryJob(new Date(), { force: true });
    assert.equal(summaryNow.ok, false);
    assert.match(summaryNow.reason, /already cancelled; no summary sent/);

    const summaryDay = await svc.runGameDaySummaryJob(new Date(game.game_date + 'T09:05:00-07:00'), { force: true });
    assert.equal(summaryDay.ok, false);
    assert.match(summaryDay.reason, /already cancelled; no summary sent/);

    const auto = await svc.runAutoCancelJob(new Date(game.game_date + 'T16:05:00-07:00'), { force: true });
    assert.equal(auto.ok, false);
    assert.match(auto.reason, /already cancelled; no auto-cancel sent/);

    const later = addDaysISO(game.game_date, 7);
    const nextMails = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    assert.ok(!nextMails.some((l) => String(l.payload).includes(later) && String(l.payload).includes('"kind": "reminder"')));
  });
});

describe('notification log pruning', () => {
  before(async () => {
    await openTestDatabase();
  });
  after(async () => {
    await closeTestDatabase();
  });
  afterEach(() => {
    notify.resetPruneClock();
  });

  it('deletes job_logs older than 90 days and keeps newer ones', async () => {
    const db = getDb();
    await db.run('DELETE FROM job_logs');
    const now = new Date('2026-11-30T12:00:00.000Z');
    const oldAt = new Date(now.getTime() - 91 * 24 * 60 * 60 * 1000).toISOString();
    const exact = notify.logCutoffIso(now, 90);
    const recent = new Date(now.getTime() - 89 * 24 * 60 * 60 * 1000).toISOString();
    await db.run('INSERT INTO job_logs (job_type, payload, created_at) VALUES (?, ?, ?)', ['old', '{}', oldAt]);
    await db.run('INSERT INTO job_logs (job_type, payload, created_at) VALUES (?, ?, ?)', ['exact', '{}', exact]);
    await db.run('INSERT INTO job_logs (job_type, payload, created_at) VALUES (?, ?, ?)', ['recent', '{}', recent]);
    const result = await notify.pruneOldLogs({ force: true, now });
    assert.equal(result.skipped, false);
    assert.equal(result.deleted, 1);
    assert.equal(result.cutoff, exact);
    const left = await db.all('SELECT job_type FROM job_logs ORDER BY job_type');
    assert.deepEqual(left.map((r) => r.job_type), ['exact', 'recent']);

    await db.run('INSERT INTO job_logs (job_type, payload, created_at) VALUES (?, ?, ?)', ['old2', '{}', oldAt]);
    const skipped = await notify.pruneOldLogs({ now });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.deleted, 0);
    assert.ok(await db.get("SELECT id FROM job_logs WHERE job_type = 'old2'"));

    const forced = await notify.pruneOldLogs({ force: true, now });
    assert.equal(forced.skipped, false);
    assert.equal(forced.deleted, 1);
    assert.equal(await db.get("SELECT id FROM job_logs WHERE job_type = 'old2'"), undefined);
  });

  it('prunes stale logs when notify.log runs', async () => {
    const db = getDb();
    await db.run('DELETE FROM job_logs');
    const oldAt = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
    await db.run('INSERT INTO job_logs (job_type, payload, created_at) VALUES (?, ?, ?)', ['ancient', '{}', oldAt]);
    await notify.log('keepalive', { ok: true, stub: true });
    assert.equal(await db.get("SELECT id FROM job_logs WHERE job_type = 'ancient'"), undefined);
    assert.ok(await db.get("SELECT id FROM job_logs WHERE job_type = 'keepalive'"));
  });
});
