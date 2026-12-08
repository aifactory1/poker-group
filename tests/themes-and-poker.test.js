'use strict';

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';

const fs = require('fs');
const os = require('os');
const path = require('path');
const setupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-themes-setup-'));
process.env.SETUP_TOKEN_PATH = path.join(setupDir, 'setup-token.json');

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getDb } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const notify = require('../src/notify');
const svc = require('../src/services');
const events = require('../src/events');
const { createApp } = require('../src/app');

const ENV_KEYS = ['EMAIL_PROVIDER', 'RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_REPLY_TO', 'EMAIL_TEST_TO'];
const savedEnv = {};
const NOW = new Date('2026-01-05T09:00:00-07:00');

async function mailLogs(kind) {
  const rows = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email' ORDER BY id");
  return rows.map((r) => JSON.parse(r.payload)).filter((p) => p.meta && p.meta.kind === kind);
}

let server;
let base;

class Client {
  constructor() { this.cookies = {}; }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => k + '=' + v).join('; '); }
  store(res) {
    for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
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
  async post(p, data) {
    const res = await fetch(base + p, {
      method: 'POST',
      headers: { cookie: this.cookieHeader(), 'content-type': 'application/x-www-form-urlencoded' },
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

describe('themed Monday games', () => {
  const admin = new Client();
  let gina;
  let game;
  const FAR = '2099-01-05'; // a Monday, years ahead

  before(async () => {
    for (const key of ENV_KEYS) { savedEnv[key] = process.env[key]; delete process.env[key]; }
    await openTestDatabase();
    require('../src/config').config.adminPassword = 'test-password-123';
    await seed();
    gina = await svc.createPlayer({ name: 'Gina', email: 'gina.theme@gmail.com' });
    await svc.ensureUpcomingGames(8);
    game = await svc.nextPlayerFacingGame();
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port;
    const page = await admin.get('/login');
    await admin.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
  });

  after(async () => {
    notify.setFetch();
    if (server) await new Promise((r) => server.close(r));
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await closeTestDatabase();
  });

  afterEach(() => notify.setFetch());

  it('a game with no theme is unchanged: plain subjects, no title on the pages', async () => {
    assert.equal(game.theme_title, null);
    await svc.runInviteJob(new Date(), { force: true });
    const invites = await mailLogs('invite');
    assert.ok(invites.length > 0);
    assert.ok(invites.every((p) => /you're invited for/.test(p.subject)));
    const page = await new Client().get('/rsvp/' + gina.rsvp_token);
    assert.equal(page.res.status, 200);
    assert.doesNotMatch(page.text, /rsvp-theme-title/);
  });

  it('stores a theme weeks ahead, validates it, and clears it', async () => {
    const saved = await svc.setGameTheme(FAR, { title: ' Poker & Pizza Night ', note: 'Pizza is on the house' });
    assert.equal(saved.theme_title, 'Poker & Pizza Night');
    assert.equal(saved.theme_note, 'Pizza is on the house');
    assert.equal(saved.status, 'scheduled');
    await assert.rejects(() => svc.setGameTheme(FAR, { title: '', note: 'orphan note' }), /title/i);
    await assert.rejects(() => svc.setGameTheme(FAR, { title: 'x'.repeat(svc.THEME_TITLE_MAX + 1) }), /too long/i);
    await assert.rejects(() => svc.setGameTheme('2099-01-06', { title: 'Tuesday' }), /Mondays/i);
    const cleared = await svc.setGameTheme(FAR, {});
    assert.equal(cleared.theme_title, null);
    assert.equal(cleared.theme_note, null);
    assert.equal(svc.themeOf(cleared), null);
  });

  it('setting a theme after the invite went out sends nothing by itself', async () => {
    const before = (await getDb().get("SELECT COUNT(*) AS n FROM job_logs WHERE job_type = 'email'")).n;
    await svc.setGameTheme(game.game_date, { title: 'Poker & Pizza Night', note: 'Bring $5 for the pie fund' });
    const after = (await getDb().get("SELECT COUNT(*) AS n FROM job_logs WHERE job_type = 'email'")).n;
    assert.equal(Number(after), Number(before));
  });

  it('the optional update button emails players with the title, and only when asked', async () => {
    const result = await svc.sendThemeUpdate(game.game_date, NOW);
    assert.ok(result.count > 0);
    const mails = await mailLogs('theme_update');
    assert.equal(mails.length, result.count);
    assert.ok(mails.every((p) => /^Update: Poker & Pizza Night — /.test(p.subject)));
    assert.ok(mails.every((p) => /Bring \$5 for the pie fund/.test(p.text)));
    await svc.setGameTheme(game.game_date, {});
    await assert.rejects(() => svc.sendThemeUpdate(game.game_date, NOW), /no title/i);
    await svc.setGameTheme(game.game_date, { title: 'Poker & Pizza Night', note: 'Bring $5 for the pie fund' });
  });

  it('invite, reminder and summary lead with the title and carry the note', async () => {
    await getDb().run('DELETE FROM job_logs');
    await svc.runInviteJob(new Date(), { force: true });
    await svc.runReminderJob(new Date(), { force: true });
    await svc.runGameDaySummaryJob(new Date(), { force: true });
    for (const kind of ['invite', 'reminder']) {
      const mails = await mailLogs(kind);
      assert.ok(mails.length > 0, kind + ' sent');
      assert.ok(mails.every((p) => /^(Reminder: )?Poker & Pizza Night — /.test(p.subject)), kind + ' subject: ' + mails[0].subject);
      assert.ok(mails.every((p) => /Bring \$5 for the pie fund/.test(p.text)), kind + ' note in text');
      assert.ok(mails.every((p) => /Bring \$5 for the pie fund/.test(p.html)), kind + ' note in html');
    }
    const summary = (await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email' ORDER BY id"))
      .map((r) => JSON.parse(r.payload)).filter((p) => /today/.test(p.subject || ''));
    assert.ok(summary.length > 0, 'summary sent');
    assert.ok(summary.every((p) => /^Poker & Pizza Night — today, /.test(p.subject)));
  });

  it('the player RSVP and who\'s-playing pages show the title and note', async () => {
    const player = new Client();
    const rsvp = await player.get('/rsvp/' + gina.rsvp_token);
    assert.match(rsvp.text, /id="rsvp-theme-title"[^>]*>Poker &amp; Pizza Night</);
    assert.match(rsvp.text, /id="rsvp-theme-note"[^>]*>Bring \$5 for the pie fund</);
    const who = await player.get('/rsvp/' + gina.rsvp_token + '/whos');
    assert.match(who.text, /id="whos-theme-title"[^>]*>Poker &amp; Pizza Night</);
    assert.match(who.text, /Bring \$5 for the pie fund/);
  });

  it('the dashboard game card shows the title', async () => {
    const dash = await admin.get('/');
    assert.match(dash.text, /Poker &amp; Pizza Night/);
  });

  it('the calendar saves a theme from a future Monday, shows a star, and clears it', async () => {
    const [y, m] = FAR.split('-');
    const page = await admin.get('/calendar?year=' + y + '&month=' + Number(m) + '&date=' + FAR);
    assert.match(page.text, /id="theme-form"/);
    const saved = await admin.post('/calendar/theme', {
      _csrf: csrfFrom(page.text), date: FAR, year: y, month: String(Number(m)),
      theme_title: 'Tournament Night', theme_note: 'Buy-in $20',
    });
    assert.equal(saved.res.status, 302);
    const after = await admin.get('/calendar?year=' + y + '&month=' + Number(m) + '&date=' + FAR);
    assert.match(after.text, /class="cal-star"/);
    assert.match(after.text, /Tournament Night/);
    assert.match(after.text, /id="theme-clear"/);
    const cleared = await admin.post('/calendar/theme', {
      _csrf: csrfFrom(after.text), date: FAR, year: y, month: String(Number(m)), action: 'clear',
    });
    assert.equal(cleared.res.status, 302);
    assert.equal((await svc.getGameByDate(FAR)).theme_title, null);
  });

  it('refuses a theme on a non-Monday or a past date over HTTP', async () => {
    const page = await admin.get('/calendar');
    const csrf = csrfFrom(page.text);
    await admin.post('/calendar/theme', { _csrf: csrf, date: '2099-01-06', year: '2099', month: '1', theme_title: 'Nope' });
    assert.equal(await svc.getGameByDate('2099-01-06'), undefined);
    const past = await admin.post('/calendar/theme', { _csrf: csrf, date: '2020-01-06', year: '2020', month: '1', theme_title: 'Nope' });
    assert.equal(past.res.status, 302);
    const g = await svc.getGameByDate('2020-01-06');
    assert.ok(!g || !g.theme_title);
  });
});

describe('extra poker nights', () => {
  const admin = new Client();
  let ann;
  let ben;
  const POKER_DAY = '2099-03-12'; // a Thursday

  before(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    await openTestDatabase();
    require('../src/config').config.adminPassword = 'test-password-123';
    await seed();
    await getDb().run("UPDATE players SET active = 0 WHERE email LIKE '%@example.com'");
    ann = await svc.createPlayer({ name: 'Ann', email: 'ann.poker@gmail.com' });
    ben = await svc.createPlayer({ name: 'Ben', email: 'ben.poker@gmail.com' });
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

  afterEach(() => notify.setFetch());

  it('the type column exists, defaults to "event", and the migration can run twice', async () => {
    const { event } = await events.createEvent({
      title: 'Dinner', event_date: POKER_DAY, start_time: '18:30', location: 'Somewhere',
    }, { now: NOW });
    assert.equal(event.event_type, 'event');
    const { applySchemaUpdates, tableColumns } = require('../src/migrate');
    const db = getDb();
    // Simulate a database from before this feature: no event_type column, one existing event.
    if (db.dialect !== 'postgres') {
      await db.run('ALTER TABLE events DROP COLUMN event_type');
      assert.ok(!(await tableColumns(db, 'events')).includes('event_type'));
      await applySchemaUpdates(db);
      await applySchemaUpdates(db); // idempotent
      assert.ok((await tableColumns(db, 'events')).includes('event_type'));
    }
    assert.equal((await events.getEvent(event.id)).event_type, 'event');
  });

  it('defaults to Poker Night at 7:30 PM, both editable', async () => {
    const { event } = await events.createEvent({
      event_type: 'poker', title: '', event_date: POKER_DAY, start_time: '', location: 'Ann\'s house',
    }, { now: NOW });
    assert.equal(event.event_type, 'poker');
    assert.equal(event.title, 'Poker Night');
    assert.equal(event.start_time, '19:30');
    const { event: custom } = await events.createEvent({
      event_type: 'poker', title: 'Tournament', event_date: POKER_DAY, start_time: '20:00', location: 'Ben\'s house',
    }, { now: NOW });
    assert.equal(custom.title, 'Tournament');
    assert.equal(custom.start_time, '20:00');
    assert.equal(events.normalizeType('nonsense'), 'event');
  });

  it('emails say extra poker night, in addition to Monday, and never "separate from the Monday game"', async () => {
    await getDb().run('DELETE FROM job_logs');
    const { event } = await events.createEvent({
      event_type: 'poker', title: '', event_date: POKER_DAY, start_time: '', location: 'Ann\'s house',
    }, { sendInvites: true, now: NOW });
    const invites = (await mailLogs('event_invite')).filter((p) => p.meta.eventId === event.id);
    assert.equal(invites.length, 2);
    for (const p of invites) {
      assert.match(p.subject, /^Poker Night: Thu Mar 12, 7:30 PM — can you make it\?/);
      assert.match(p.text, /Extra poker night/);
      assert.match(p.text, /in addition to our regular Monday game/);
      assert.doesNotMatch(p.text, /separate from the Monday game/);
      assert.match(p.html, /Extra poker night/);
      assert.doesNotMatch(p.html, /separate from the Monday game/);
    }
    // Reminder, change notice and cancellation keep the wording.
    const rem = await events.runEventReminderJob(new Date(new Date(POKER_DAY + 'T12:00:00-07:00').getTime() - 36 * 3600 * 1000));
    assert.ok(rem);
    const reminders = (await mailLogs('event_reminder')).filter((p) => p.meta.eventId === event.id);
    assert.ok(reminders.length > 0);
    assert.ok(reminders.every((p) => /in addition to our regular Monday game/.test(p.text)));
    assert.ok(rem);
    await events.cancelEvent(event.id, { now: NOW, reason: 'Rain' });
    const cancels = (await mailLogs('event_cancel')).filter((p) => p.meta.eventId === event.id);
    assert.equal(cancels.length, 2);
    assert.ok(cancels.every((p) => /in addition to our regular Monday game/.test(p.text)));
  });

  it('a regular event keeps the "separate from the Monday game" wording', async () => {
    await getDb().run('DELETE FROM job_logs');
    const { event } = await events.createEvent({
      title: 'Quarterly Dinner', event_date: POKER_DAY, start_time: '18:30', location: 'Mastro\'s',
    }, { sendInvites: true, now: NOW });
    const invites = (await mailLogs('event_invite')).filter((p) => p.meta.eventId === event.id);
    assert.ok(invites.length > 0);
    assert.ok(invites.every((p) => /separate from the Monday game/.test(p.text)));
    assert.ok(invites.every((p) => !/Extra poker night/.test(p.text)));
  });

  it('the type can be changed when editing', async () => {
    const { event } = await events.createEvent({
      title: 'Hangout', event_date: POKER_DAY, start_time: '18:30', location: 'Park',
    }, { now: NOW });
    await events.updateEvent(event.id, { ...event, event_type: 'poker' }, { now: NOW });
    assert.equal((await events.getEvent(event.id)).event_type, 'poker');
  });

  it('the New event form prefills date, type, title and time from the calendar', async () => {
    const poker = await admin.get('/events/new?event_date=' + POKER_DAY + '&event_type=poker');
    assert.equal(poker.res.status, 200);
    assert.match(poker.text, /name="event_type" value="poker" checked/);
    assert.match(poker.text, /id="event-title"[^>]*value="Poker Night"/);
    assert.match(poker.text, /id="event-time"[^>]*value="19:30"/);
    assert.match(poker.text, new RegExp('id="event-date"[^>]*value="' + POKER_DAY + '"'));
    assert.match(poker.text, /id="event-monday-hint" hidden/);
    const other = await admin.get('/events/new?event_date=' + POKER_DAY + '&event_type=event');
    assert.match(other.text, /name="event_type" value="event" checked/);
    assert.match(other.text, /id="event-time"[^>]*value="18:30"/);
    assert.doesNotMatch(other.text, /value="Poker Night"/);
  });

  it('shows the Monday hint when the prefilled date is a Monday', async () => {
    const page = await admin.get('/events/new?event_date=2099-03-09');
    assert.match(page.text, /Playing poker that night\? Use the Monday game's theme instead\./);
    assert.doesNotMatch(page.text, /id="event-monday-hint" hidden/);
  });

  it('creates an extra poker night over HTTP, and shows it on the pages', async () => {
    const page = await admin.get('/events/new?event_date=' + POKER_DAY + '&event_type=poker');
    const { res } = await admin.post('/events', {
      _csrf: csrfFrom(page.text), event_type: 'poker', title: 'Poker Night', event_date: POKER_DAY,
      start_time: '19:30', location: 'Ann\'s house', notes: '', rsvp_deadline: '',
      invitees_present: '1', invitee_ids: [String(ann.id)], send_invites: '1',
    });
    assert.match(res.headers.get('location'), /^\/events\/\d+$/);
    const id = Number(res.headers.get('location').split('/').pop());
    const detail = await admin.get('/events/' + id);
    assert.match(detail.text, /id="event-type-label"/);
    assert.match(detail.text, /Extra poker night/);
    const player = await new Client().get('/rsvp/' + ann.rsvp_token + '/event/' + id);
    assert.equal(player.res.status, 200);
    assert.match(player.text, /Extra poker night/);
    assert.match(player.text, /In addition to our regular Monday game/);
    assert.doesNotMatch(player.text, /Special event/);
    const list = await admin.get('/events');
    assert.match(list.text, /title="Extra poker night"/);
  });

  it('the calendar offers both choices on a non-Monday, with a poker marker on the day', async () => {
    const [y, m] = POKER_DAY.split('-');
    const page = await admin.get('/calendar?year=' + y + '&month=' + Number(m) + '&date=2099-03-13');
    assert.equal(page.res.status, 200);
    assert.match(page.text, /id="cal-new-poker" href="\/events\/new\?event_date=2099-03-13&amp;event_type=poker"/);
    assert.match(page.text, /id="cal-new-event" href="\/events\/new\?event_date=2099-03-13&amp;event_type=event"/);
    // Cells on non-Mondays open the panel (not the form directly).
    assert.match(page.text, /href="\/calendar\?year=2099&amp;month=3&amp;date=2099-03-14#cal-details"/);
    assert.match(page.text, /class="cal-spade"/);
    assert.match(page.text, /Extra poker night/);
    // A Monday offers the theme panel instead of the event choices.
    const monday = await admin.get('/calendar?year=' + y + '&month=' + Number(m) + '&date=2099-03-09');
    assert.match(monday.text, /id="theme-form"/);
    assert.doesNotMatch(monday.text, /id="cal-new-poker"/);
  });
});
