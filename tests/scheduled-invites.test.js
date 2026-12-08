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
const jobs = require('../src/jobs');

const NOW = new Date('2099-01-05T09:00:00-07:00');
const phx = (local) => new Date(local + ':00-07:00');

async function mailLogs(kind) {
  const rows = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email' ORDER BY id");
  return rows.map((r) => JSON.parse(r.payload)).filter((p) => p.meta && p.meta.kind === kind);
}
async function inviteTos(eventId) {
  return (await mailLogs('event_invite')).filter((p) => p.meta.eventId === eventId).map((p) => p.to).sort();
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

const BASE = { event_date: '2099-02-20', start_time: '18:30', location: 'Ann\'s house', notes: '' };
const FORM = { invite_send_present: '1' };

describe('scheduled event invites', () => {
  const admin = new Client();
  let ann;
  let ben;
  let cal;

  before(async () => {
    for (const key of ENV_KEYS) { savedEnv[key] = process.env[key]; delete process.env[key]; }
    await openTestDatabase();
    require('../src/config').config.adminPassword = 'test-password-123';
    await seed();
    await getDb().run("UPDATE players SET active = 0 WHERE email LIKE '%@example.com'");
    ann = await svc.createPlayer({ name: 'Ann', email: 'ann.sched@gmail.com' });
    ben = await svc.createPlayer({ name: 'Ben', email: 'ben.sched@gmail.com' });
    cal = await svc.createPlayer({ name: 'Cal', email: 'cal.sched@gmail.com' });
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

  it('defaults: invite 7 days before at 10:00 AM, RSVP-by 2 days before the event', async () => {
    const { event, invites } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Defaults', invite_send: 'scheduled' }, { now: NOW }
    );
    assert.equal(invites, null);
    assert.equal(event.invite_send_at, '2099-02-13T10:00');
    assert.equal(event.rsvp_deadline, '2099-02-18');
    assert.equal(event.invite_batch_sent_at, null);
    assert.equal(events.inviteStatusText(event), 'Invite scheduled for Fri Feb 13, 10:00 AM');
  });

  it('a custom send time is kept; "Now" sends right away', async () => {
    const { event } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Custom', invite_send: 'scheduled', invite_send_date: '2099-02-01', invite_send_time: '14:30' }, { now: NOW }
    );
    assert.equal(event.invite_send_at, '2099-02-01T14:30');
    const { event: nowEvent, invites } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Send now', invite_send: 'now' }, { now: NOW }
    );
    assert.equal(invites.count, 3);
    assert.equal(nowEvent.invite_send_at, null);
    assert.ok(nowEvent.invite_batch_sent_at);
    assert.match(events.inviteStatusText(nowEvent), /^Invites emailed /);
  });

  it('validation: send time in the past, send date on/after RSVP-by, RSVP-by after the event', async () => {
    await assert.rejects(
      () => events.createEvent({ ...BASE, ...FORM, title: 'Past send', invite_send: 'scheduled', invite_send_date: '2099-01-04' }, { now: NOW }),
      /already passed.*Now/i
    );
    await assert.rejects(
      () => events.createEvent({ ...BASE, ...FORM, title: 'Same day', invite_send: 'scheduled', invite_send_date: '2099-02-18', rsvp_deadline: '2099-02-18' }, { now: NOW }),
      /invite has to go out before the RSVP-by date/i
    );
    await assert.rejects(
      () => events.createEvent({ ...BASE, ...FORM, title: 'After', invite_send: 'scheduled', rsvp_deadline: '2099-02-21' }, { now: NOW }),
      /RSVP-by date must be on or before the event date/i
    );
    // Default send date (7 days before) landing after an early RSVP-by is rejected too.
    await assert.rejects(
      () => events.createEvent({ ...BASE, ...FORM, title: 'Early deadline', invite_send: 'scheduled', rsvp_deadline: '2099-02-10' }, { now: NOW }),
      /invite has to go out before the RSVP-by date/i
    );
  });

  it('the scheduled send fires once at the right time, only to the invite list at that moment', async () => {
    await getDb().run('DELETE FROM job_logs');
    const { event } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Dinner', invite_send: 'scheduled' },
      { inviteeIds: [ann.id, ben.id], now: NOW }
    );
    // Too early.
    await events.runScheduledEventInviteJob(phx('2099-02-13T09:59'));
    assert.deepEqual(await inviteTos(event.id), []);

    // Cal is added before the send date; Ben is removed.
    await events.addInvitee(event.id, cal.id, { now: NOW });
    await events.removeInvitee(event.id, ben.id, { now: NOW });

    // Two overlapping passes at the send time: still exactly one email per invitee.
    await Promise.all([
      events.runScheduledEventInviteJob(phx('2099-02-13T10:00')),
      events.runScheduledEventInviteJob(phx('2099-02-13T10:00')),
    ]);
    await events.runScheduledEventInviteJob(phx('2099-02-13T10:05'));
    await events.runEventJobs(phx('2099-02-14T10:00'));
    assert.deepEqual(await inviteTos(event.id), ['ann.sched@gmail.com', 'cal.sched@gmail.com']);
    const after = await events.getEvent(event.id);
    assert.ok(after.invite_batch_sent_at);
    assert.equal(events.inviteScheduled(after), false);

    // Someone added after the send is not emailed automatically.
    await events.addInvitee(event.id, ben.id, { now: phx('2099-02-14T10:00') });
    await events.runScheduledEventInviteJob(phx('2099-02-15T10:00'));
    assert.deepEqual(await inviteTos(event.id), ['ann.sched@gmail.com', 'cal.sched@gmail.com']);
  });

  it('Send now sends the invite and finishes the scheduled send', async () => {
    await getDb().run('DELETE FROM job_logs');
    const { event } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Send now later', invite_send: 'scheduled' }, { inviteeIds: [ann.id], now: NOW }
    );
    const page = await admin.get('/events/' + event.id);
    assert.match(page.text, /Invite scheduled for Fri Feb 13, 10:00 AM/);
    assert.match(page.text, /id="send-invites-now-btn"/);
    assert.match(page.text, /id="edit-invite-schedule-btn"/);
    assert.match(page.text, /Send invite early/);
    const sent = await admin.post('/events/' + event.id + '/send-invites', { _csrf: csrfFrom(page.text) });
    assert.equal(sent.res.status, 302);
    assert.deepEqual(await inviteTos(event.id), ['ann.sched@gmail.com']);
    await events.runScheduledEventInviteJob(phx('2099-02-13T10:00'));
    assert.deepEqual(await inviteTos(event.id), ['ann.sched@gmail.com'], 'scheduled send does not repeat it');
    const detail = await admin.get('/events/' + event.id);
    assert.match(detail.text, /Invites emailed \w{3} \w{3} \d+/);
    assert.doesNotMatch(detail.text, /Invite scheduled for/);
  });

  it('cancelling before the send cancels the scheduled send and emails nobody', async () => {
    await getDb().run('DELETE FROM job_logs');
    const { event } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Cancelled', invite_send: 'scheduled' }, { now: NOW }
    );
    const result = await events.cancelEvent(event.id, { now: NOW });
    assert.equal(result.count, 0);
    await events.runScheduledEventInviteJob(phx('2099-02-13T10:00'));
    await events.runEventJobs(phx('2099-02-14T10:00'));
    const all = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    assert.equal(all.length, 0);
  });

  it('the reminder never goes out before the invite', async () => {
    await getDb().run('DELETE FROM job_logs');
    // Event Feb 20, RSVP-by Feb 18 -> reminder day Feb 17 10:00. Schedule the invite for Feb 18? must be before RSVP-by.
    const { event } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Late invite', invite_send: 'scheduled', invite_send_date: '2099-02-17', invite_send_time: '12:00' }, { now: NOW }
    );
    await events.runEventReminderJob(phx('2099-02-17T10:00'));
    const remFor = async () => (await mailLogs('event_reminder')).filter((p) => p.meta.eventId === event.id).length;
    assert.equal(await remFor(), 0, 'invite not out yet');
    assert.equal((await events.getEvent(event.id)).reminder_sent_at, null, 'reminder not used up');
    await events.runScheduledEventInviteJob(phx('2099-02-17T12:00'));
    assert.equal((await inviteTos(event.id)).length, 3);
    await events.runEventReminderJob(phx('2099-02-17T12:01'));
    assert.equal(await remFor(), 0, 'invite went out after the reminder was due: no duplicate');
  });

  it('editing the event date keeps the chosen send date but re-validates it', async () => {
    const { event } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Moved', invite_send: 'scheduled', invite_send_date: '2099-02-10' }, { now: NOW }
    );
    // Move the event earlier so the RSVP-by default (2 days before) is before the kept send date.
    await assert.rejects(
      () => events.updateEvent(event.id, { ...BASE, ...FORM, title: 'Moved', event_date: '2099-02-11', invite_send: 'scheduled', invite_send_date: '2099-02-10' }, { now: NOW }),
      /invite has to go out before the RSVP-by date/i
    );
    assert.equal((await events.getEvent(event.id)).event_date, '2099-02-20');
    // Move it a bit: send date kept.
    const ok = await events.updateEvent(event.id, { ...BASE, ...FORM, title: 'Moved', event_date: '2099-02-25', invite_send: 'scheduled', invite_send_date: '2099-02-10' }, { now: NOW });
    assert.equal(ok.event.invite_send_at, '2099-02-10T10:00');
    // Send date now in the past.
    await assert.rejects(
      () => events.updateEvent(event.id, { ...BASE, ...FORM, title: 'Moved', invite_send: 'scheduled', invite_send_date: '2099-01-01' }, { now: NOW }),
      /already passed/i
    );
  });

  it('existing unsent events stay unsent and unscheduled; sent ones are unaffected', async () => {
    const { event: legacy } = await events.createEvent({ ...BASE, title: 'Legacy unsent' }, { now: NOW });
    assert.equal(legacy.invite_send_at, null);
    const { event: legacySent } = await events.createEvent({ ...BASE, title: 'Legacy sent' }, { sendInvites: true, now: NOW });
    await events.runScheduledEventInviteJob(phx('2099-02-19T10:00'));
    assert.equal((await inviteTos(legacy.id)).length, 0);
    // Migration is repeatable and does not schedule anything.
    const { applySchemaUpdates, tableColumns } = require('../src/migrate');
    const db = getDb();
    await applySchemaUpdates(db);
    await applySchemaUpdates(db);
    const cols = await tableColumns(db, 'events');
    assert.ok(cols.includes('invite_send_at') && cols.includes('invite_batch_sent_at'));
    assert.equal((await events.getEvent(legacy.id)).invite_send_at, null);
    // Editing a legacy unsent event without choosing keeps it unscheduled.
    const page = await admin.get('/events/' + legacy.id + '/edit');
    assert.match(page.text, /name="invite_send" value="none" checked/);
    await events.updateEvent(legacy.id, { ...BASE, ...FORM, title: 'Legacy unsent renamed' }, { now: NOW });
    assert.equal((await events.getEvent(legacy.id)).invite_send_at, null);
    // Editing a legacy sent event doesn't offer the choice.
    const sentEdit = await admin.get('/events/' + legacySent.id + '/edit');
    assert.match(sentEdit.text, /id="invite-send-sent"/);
    assert.doesNotMatch(sentEdit.text, /id="invite-send-picker"/);
  });

  it('the New event form offers On a date (default) and Now; lists and calendar say invite scheduled', async () => {
    const form = await admin.get('/events/new');
    assert.match(form.text, /name="invite_send" value="scheduled" checked/);
    assert.match(form.text, /name="invite_send" value="now"/);
    assert.doesNotMatch(form.text, /value="none"/);
    assert.match(form.text, /Leave blank to use 2 days before the event/);
    const { event } = await events.createEvent(
      { ...BASE, ...FORM, title: 'Calendar dinner', invite_send: 'scheduled' }, { now: NOW }
    );
    const list = await admin.get('/events');
    assert.match(list.text, /Invite scheduled for Fri Feb 13, 10:00 AM/);
    const cal = await admin.get('/calendar?year=2099&month=2&date=2099-02-20');
    assert.match(cal.text, /invite scheduled/);
    const dash = await admin.get('/');
    assert.equal(dash.res.status, 200);
    void event;
  });

  it('the Monday game jobs are unaffected by scheduled event invites', async () => {
    await svc.ensureUpcomingGames(4);
    const before = await getDb().all('SELECT id, status, game_date FROM game_nights ORDER BY id');
    await events.runEventJobs(phx('2099-02-13T10:00'));
    await jobs.tick ? null : null;
    const after = await getDb().all('SELECT id, status, game_date FROM game_nights ORDER BY id');
    assert.deepEqual(after, before);
    const gameInvites = (await mailLogs('invite'));
    assert.equal(gameInvites.length, 0);
  });
});
