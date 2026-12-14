'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';
process.env.SETUP_TOKEN_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'poker-cap-')), 'setup-token.json');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { getDb } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const { createApp } = require('../src/app');
const svc = require('../src/services');

let server;
let base;
let game;
const P = {};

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
  async post(p, data, json = false) {
    const headers = { cookie: this.cookieHeader(), 'content-type': 'application/x-www-form-urlencoded' };
    if (json) headers.accept = 'application/json';
    const res = await fetch(base + p, { method: 'POST', headers, body: new URLSearchParams(data).toString(), redirect: 'manual' });
    this.store(res);
    const text = await res.text();
    let body = null;
    if (json) { try { body = JSON.parse(text); } catch { body = null; } }
    return { res, text, body };
  }
}

function csrfFrom(html) {
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(m, 'csrf token present');
  return m[1];
}

async function login() {
  const c = new Client();
  const page = await c.get('/login');
  await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
  return c;
}

async function mails(kind) {
  const rows = await getDb().all("SELECT payload FROM job_logs WHERE job_type = 'email' ORDER BY id");
  return rows.map((r) => JSON.parse(r.payload)).filter((p) => p.meta && p.meta.kind === kind);
}

async function setCap(n) {
  await svc.updateSettings({ max_players: n === 0 ? '' : String(n) });
}

async function yes(p, party = 1) {
  return svc.saveRsvp(p.id, game.id, { status: 'yes', party_size: party, notify: false });
}

async function no(p) {
  return svc.saveRsvp(p.id, game.id, { status: 'no', notify: false });
}

async function reset() {
  const db = getDb();
  await db.run('DELETE FROM rsvps');
  await db.run('DELETE FROM game_waitlist');
  await db.run('DELETE FROM game_full_notices');
  await db.run('DELETE FROM job_runs');
  await db.run("DELETE FROM job_logs WHERE job_type = 'email'");
  await db.run("UPDATE players SET active = 0 WHERE email NOT LIKE '%@cap.test'");
  await db.run("UPDATE players SET active = 1 WHERE email LIKE '%@cap.test' AND name IN ('Ann', 'Bo', 'Cy', 'Di', 'Ed', 'Flo')");
  await db.run("DELETE FROM players WHERE name IN ('Gus', 'Hal')");
  await db.run("UPDATE settings SET max_players = 0 WHERE id = 1");
}

describe('Player cap, full game, waitlist and no more Maybe', () => {
  before(async () => {
    await openTestDatabase();
    require('../src/config').config.adminPassword = 'test-password-123';
    await seed();
    for (const name of ['Ann', 'Bo', 'Cy', 'Di', 'Ed', 'Flo']) {
      P[name] = await svc.createPlayer({ name, email: name.toLowerCase() + '@cap.test' });
    }
    game = await svc.nextPlayerFacingGame();
    await svc.restoreGame(game.game_date);
    game = await svc.getGame(game.id);
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await closeTestDatabase();
  });

  beforeEach(reset);

  it('Max players defaults to no limit, saves, and blank clears it', async () => {
    assert.equal((await svc.getSettings()).max_players, 0);
    assert.equal((await svc.updateSettings({ max_players: '6' })).max_players, 6);
    // Saving something else leaves the cap alone.
    assert.equal((await svc.updateSettings({ group_name: 'Poker Group' })).max_players, 6);
    assert.equal((await svc.updateSettings({ max_players: '' })).max_players, 0);
    await svc.updateSettings({ max_players: '5' });
    assert.equal((await svc.updateSettings({ max_players: '0' })).max_players, 0);
    for (const bad of ['-1', 'abc', '2.5', '100']) {
      await assert.rejects(() => svc.updateSettings({ max_players: bad }), /Max players/);
    }
    assert.equal(svc.rsvpChoiceUrls(P.Ann).maybeUrl, undefined);
  });

  it('counts Yes players plus guests (active players only) and with no cap everyone can say Yes', async () => {
    await yes(P.Ann, 2);
    await yes(P.Bo, 1);
    await no(P.Cy);
    assert.equal(await svc.headcountForGame(game.id), 3);
    assert.equal((await svc.tallyForGame(game)).yesPeople, 3);
    const cap = await svc.capacityFor(game);
    assert.equal(cap.hasCap, false);
    assert.equal(cap.full, false);
    await yes(P.Di, 8); // no limit: allowed
    assert.equal(await svc.headcountForGame(game.id), 11);
  });

  it('blocks a new Yes and extra guests once the game is full; No is always allowed', async () => {
    await setCap(4);
    await yes(P.Ann, 2);
    await yes(P.Bo, 2);
    assert.equal((await svc.capacityFor(game)).full, true);
    assert.equal((await svc.tallyForGame(game)).spotsLeft, 0);

    await assert.rejects(() => yes(P.Cy), (err) => err.status === 409 && err.code === 'game_full' && /game is full/.test(err.message));
    assert.equal(await svc.getRsvp(P.Cy.id, game.id), undefined, 'nothing saved');
    await assert.rejects(() => yes(P.Ann, 3), (err) => err.code === 'game_full');
    assert.equal((await svc.getRsvp(P.Ann.id, game.id)).party_size, 2, 'guests unchanged');
    await no(P.Cy); // No is always allowed
    assert.equal((await svc.getRsvp(P.Cy.id, game.id)).status, 'no');

    // Fewer guests is fine, and then the freed spot can be taken.
    await yes(P.Ann, 1);
    await yes(P.Cy, 1);
    assert.equal(await svc.headcountForGame(game.id), 4);
    // Room for some of the party: the error says how many fit.
    await setCap(5);
    await assert.rejects(() => yes(P.Di, 3), (err) => err.available === 1 && /room for 1/.test(err.detail));
  });

  it('keeps existing Yeses when the cap is lowered and only blocks new ones', async () => {
    await yes(P.Ann, 2);
    await yes(P.Bo, 2);
    await setCap(2); // headcount 4 is already over the new cap
    const cap = await svc.capacityFor(game);
    assert.equal(cap.headcount, 4);
    assert.equal(cap.over, true);
    assert.equal((await svc.getRsvp(P.Bo.id, game.id)).status, 'yes');
    // They can still edit what they already have (same party, a note) or shrink it...
    await svc.saveRsvp(P.Bo.id, game.id, { status: 'yes', party_size: 2, message: 'still in', notify: false });
    await yes(P.Bo, 1);
    // ...but not grow it, and nobody new gets in.
    await assert.rejects(() => yes(P.Bo, 3), (err) => err.code === 'game_full');
    await assert.rejects(() => yes(P.Cy), (err) => err.code === 'game_full');
    assert.equal(await svc.headcountForGame(game.id), 3);
  });

  it('is race-safe: simultaneous Yes taps can never overfill the game', async () => {
    await setCap(3);
    const players = [P.Ann, P.Bo, P.Cy, P.Di, P.Ed, P.Flo];
    const results = await Promise.allSettled(players.map((p) => yes(p)));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(rejected.length, 3);
    assert.ok(rejected.every((r) => r.reason.code === 'game_full'));
    assert.equal(await svc.headcountForGame(game.id), 3);

    // Guests too: two people each bringing a party that would not both fit.
    await reset();
    await setCap(4);
    const both = await Promise.allSettled([yes(P.Ann, 3), yes(P.Bo, 3)]);
    assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await svc.headcountForGame(game.id), 3);
  });

  it('emails "This week\'s game is full" once, only to people who have not answered', async () => {
    await setCap(3);
    await no(P.Cy);
    await yes(P.Ann, 2);
    assert.equal((await mails('game_full')).length, 0, 'not full yet');
    await yes(P.Bo); // the moment the headcount reaches the cap
    let sent = await mails('game_full');
    assert.deepEqual(sent.map((m) => m.to).sort(), ['di@cap.test', 'ed@cap.test', 'flo@cap.test']);
    assert.match(sent[0].subject, /This week's game is full/);
    assert.match(sent[0].text, /Join the waitlist/);
    assert.ok(sent[0].text.includes(svc.rsvpUrl(P.Di)), 'links to their RSVP page, which offers the waitlist');
    assert.doesNotMatch(sent[0].text, /choice=yes/);
    assert.equal((await getDb().get('SELECT COUNT(*) AS n FROM game_full_notices WHERE game_night_id = ?', [game.id])).n, 3);

    // Never again for this game: not on the next save, not when it empties and fills, not on concurrent syncs.
    await no(P.Bo);
    await yes(P.Bo);
    await Promise.all([svc.syncGameCapacity(game), svc.syncGameCapacity(game), svc.sendGameFullEmails(game)]);
    assert.equal((await mails('game_full')).length, 3);
  });

  it('skips the Sunday reminder for a full game, and for anyone already told it is full', async () => {
    await setCap(3);
    await yes(P.Ann, 2);
    await yes(P.Bo);
    assert.deepEqual((await mails('game_full')).map((m) => m.to).sort(), ['cy@cap.test', 'di@cap.test', 'ed@cap.test', 'flo@cap.test']);

    const full = await svc.runReminderJob(new Date(), { force: true });
    assert.equal(full.ok, true);
    assert.equal(full.skipped, true);
    assert.equal(full.full, true);
    assert.equal(full.count, 0);
    assert.equal((await mails('reminder')).length, 0, 'never asks people to RSVP to a full game');
    assert.equal(await svc.jobRunExists('reminder', game.id), false);

    // A spot opens. Everyone who was told "full" is still not reminded; new people and old "Maybe" answers are.
    await yes(P.Ann, 1);
    const gus = await svc.createPlayer({ name: 'Gus', email: 'gus@cap.test' });
    const hal = await svc.createPlayer({ name: 'Hal', email: 'hal@cap.test' });
    const ts = new Date().toISOString();
    await getDb().run(
      'INSERT INTO rsvps (player_id, game_night_id, status, party_size, message, message_visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [hal.id, game.id, 'maybe', 1, '', 'organizer', ts, ts]
    );
    const run = await svc.runReminderJob(new Date(), { force: true });
    assert.equal(run.ok, true);
    assert.deepEqual((await mails('reminder')).map((m) => m.to).sort(), ['gus@cap.test', 'hal@cap.test']);
  });

  it('puts people on the waitlist in order, only when the game is full', async () => {
    await setCap(2);
    await yes(P.Ann);
    await assert.rejects(() => svc.joinWaitlist(P.Cy.id, game.id), /room again/);
    await yes(P.Bo);
    assert.equal((await svc.joinWaitlist(P.Cy.id, game.id)).position, 1);
    assert.equal((await svc.joinWaitlist(P.Di.id, game.id)).position, 2);
    assert.equal((await svc.joinWaitlist(P.Cy.id, game.id)).added, false, 'joining twice changes nothing');
    assert.deepEqual((await svc.listWaitlist(game.id)).map((w) => w.name), ['Cy', 'Di']);
    // Everyone who had not answered was told the game filled up (once), before they joined.
    assert.equal((await mails('game_full')).length, 4);
    await setCap(0);
    await assert.rejects(() => svc.joinWaitlist(P.Ed.id, game.id), /no player limit/);
  });

  it('emails the waitlist when a Yes becomes a No, once, until the game fills again', async () => {
    await setCap(2);
    await yes(P.Ann);
    await yes(P.Bo);
    await svc.joinWaitlist(P.Cy.id, game.id);
    await svc.joinWaitlist(P.Di.id, game.id);
    assert.equal((await mails('waitlist_spot_open')).length, 0);

    await no(P.Bo);
    let spot = await mails('waitlist_spot_open');
    assert.deepEqual(spot.map((m) => m.to).sort(), ['cy@cap.test', 'di@cap.test']);
    assert.match(spot[0].subject, /A spot opened/);
    assert.match(spot[0].text, /first to click gets it/);
    assert.ok(spot[0].text.includes(svc.rsvpUrl(P.Cy)));

    // Another change while it is still open does not email them again.
    await no(P.Flo);
    assert.equal((await mails('waitlist_spot_open')).length, 2);

    // Cy is first to click: Cy is in, off the waitlist, and the game is full again.
    await yes(P.Cy);
    assert.deepEqual((await svc.listWaitlist(game.id)).map((w) => w.name), ['Di']);
    await assert.rejects(() => yes(P.Ed), (err) => err.code === 'game_full');
    assert.equal((await mails('waitlist_spot_open')).length, 2);

    // Full again, so the next spot that opens emails the people still waiting.
    await no(P.Ann);
    spot = await mails('waitlist_spot_open');
    assert.equal(spot.length, 3);
    assert.equal(spot[2].to, 'di@cap.test');
  });

  it('emails the waitlist when guests drop or the cap is raised', async () => {
    await setCap(4);
    await yes(P.Ann, 2);
    await yes(P.Bo, 2);
    await svc.joinWaitlist(P.Cy.id, game.id);
    await yes(P.Ann, 1); // a guest drops out
    assert.deepEqual((await mails('waitlist_spot_open')).map((m) => m.to), ['cy@cap.test']);

    await reset();
    await setCap(2);
    await yes(P.Ann);
    await yes(P.Bo);
    await svc.joinWaitlist(P.Cy.id, game.id);
    await svc.joinWaitlist(P.Di.id, game.id);
    await setCap(3); // Eric raises the cap
    assert.deepEqual((await mails('waitlist_spot_open')).map((m) => m.to).sort(), ['cy@cap.test', 'di@cap.test']);
  });

  it('answering No takes you off the waitlist; leaving works too', async () => {
    await setCap(1);
    await yes(P.Ann);
    await svc.joinWaitlist(P.Cy.id, game.id);
    await svc.joinWaitlist(P.Di.id, game.id);
    await no(P.Cy);
    assert.deepEqual((await svc.listWaitlist(game.id)).map((w) => w.name), ['Di']);
    assert.equal((await svc.leaveWaitlist(P.Di.id, game.id)).removed, true);
    assert.deepEqual(await svc.listWaitlist(game.id), []);
  });

  it('no Maybe anywhere: refused when saved, absent from the pages and the emails', async () => {
    await assert.rejects(() => svc.saveRsvp(P.Ann.id, game.id, { status: 'maybe' }), /Yes or No/);
    const c = new Client();
    const page = await c.get('/rsvp/' + P.Ann.rsvp_token);
    assert.equal(page.res.status, 200);
    assert.doesNotMatch(page.text, /Maybe/i);
    assert.doesNotMatch(page.text, /btn-maybe/);
    const refused = await c.post('/rsvp/' + P.Ann.rsvp_token, { _csrf: csrfFrom(page.text), status: 'maybe' }, true);
    assert.equal(refused.res.status, 400);
    // A saved Maybe link from an old email does nothing.
    const old = await c.get('/rsvp/' + P.Ann.rsvp_token + '?choice=maybe');
    assert.equal(old.res.status, 200);
    assert.equal(await svc.getRsvp(P.Ann.id, game.id), undefined);
    await svc.runInviteJob(new Date(), { force: true });
    const invites = await mails('invite');
    assert.ok(invites.length > 0);
    assert.ok(invites.every((m) => !/maybe/i.test(m.text) && !/maybe/i.test(m.html || '')));
    const admin = await login();
    const dash = await admin.get('/');
    assert.doesNotMatch(dash.text, /Maybe/i);
    assert.doesNotMatch(dash.text, /btn-maybe/);
  });

  it('RSVP page and links: full notice, 409 for the page script, waitlist buttons', async () => {
    await setCap(2);
    await yes(P.Ann);
    await yes(P.Bo);
    const c = new Client();
    let page = await c.get('/rsvp/' + P.Cy.rsvp_token);
    assert.match(page.text, /This week's game is full/);
    assert.match(page.text, /Put me on the waitlist/);
    assert.doesNotMatch(page.text, /id="rsvp-full"[^>]*hidden/, 'shown up front when there is no room');

    // One-tap Yes link on a full game: nothing saved, lands on the full notice.
    const link = await c.get('/rsvp/' + P.Cy.rsvp_token + '?choice=yes');
    assert.equal(link.res.status, 302);
    assert.equal(link.res.headers.get('location'), '/rsvp/' + P.Cy.rsvp_token + '?full=1');
    assert.equal(await svc.getRsvp(P.Cy.id, game.id), undefined);

    // The page script gets a 409 with the message and what they still have.
    const json = await c.post('/rsvp/' + P.Cy.rsvp_token, { _csrf: csrfFrom(page.text), status: 'yes' }, true);
    assert.equal(json.res.status, 409);
    assert.equal(json.body.ok, false);
    assert.equal(json.body.full, true);
    assert.match(json.body.error, /This week's game is full/);
    // Without the script it is a normal redirect back to the page.
    const plain = await c.post('/rsvp/' + P.Cy.rsvp_token, { _csrf: csrfFrom(page.text), choice: 'yes' });
    assert.equal(plain.res.status, 302);
    assert.equal(plain.res.headers.get('location'), '/rsvp/' + P.Cy.rsvp_token + '?full=1');
    // No is always allowed.
    const saidNo = await c.post('/rsvp/' + P.Cy.rsvp_token, { _csrf: csrfFrom(page.text), status: 'no' }, true);
    assert.equal(saidNo.res.status, 200);
    assert.equal(saidNo.body.rsvp.status, 'no');

    // Waitlist.
    const join = await c.post('/rsvp/' + P.Cy.rsvp_token + '/waitlist', { _csrf: csrfFrom(page.text) });
    assert.equal(join.res.status, 302);
    page = await c.get('/rsvp/' + P.Cy.rsvp_token + '?waitlisted=1');
    assert.match(page.text, /You're on the waitlist \(#1\)/);
    assert.match(page.text, /Leave the waitlist/);
    // A Yes player adding guests past the cap gets the same 409.
    const ann = new Client();
    const annPage = await ann.get('/rsvp/' + P.Ann.rsvp_token);
    const guests = await ann.post('/rsvp/' + P.Ann.rsvp_token, { _csrf: csrfFrom(annPage.text), status: 'yes', party_size: '3' }, true);
    assert.equal(guests.res.status, 409);
    assert.equal(guests.body.rsvp.party_size, 1);
    // Leave.
    const leave = await c.post('/rsvp/' + P.Cy.rsvp_token + '/waitlist/leave', { _csrf: csrfFrom(page.text) });
    assert.equal(leave.res.status, 302);
    assert.deepEqual(await svc.listWaitlist(game.id), []);
  });

  it('dashboard: "X of Y spots filled", the waitlist in order, and the Settings field', async () => {
    const admin = await login();
    let settingsPage = await admin.get('/settings');
    assert.match(settingsPage.text, /name="max_players"/);
    assert.match(settingsPage.text, /placeholder="No limit"/);
    let dash = await admin.get('/');
    assert.doesNotMatch(dash.text, /spots filled/, 'no cap, no spots line');

    const saved = await admin.post('/settings', { _csrf: csrfFrom(settingsPage.text), max_players: '3' });
    assert.equal(saved.res.status, 302);
    assert.equal((await svc.getSettings()).max_players, 3);
    settingsPage = await admin.get('/settings');
    assert.match(settingsPage.text, /name="max_players"[^>]*value="3"/);

    await yes(P.Ann, 2);
    await yes(P.Bo);
    await svc.joinWaitlist(P.Di.id, game.id);
    await svc.joinWaitlist(P.Cy.id, game.id);
    dash = await admin.get('/');
    assert.match(dash.text, /<strong>3 of 3<\/strong> spots filled/);
    assert.match(dash.text, /status-pill on">Full/);
    assert.match(dash.text, /2 on the waitlist/);
    const list = dash.text.match(/id="waitlist-list">([\s\S]*?)<\/ol>/)[1];
    assert.ok(list.indexOf('Di') < list.indexOf('Cy'), 'in the order they joined');

    // Blank clears it.
    settingsPage = await admin.get('/settings');
    await admin.post('/settings', { _csrf: csrfFrom(settingsPage.text), max_players: '' });
    assert.equal((await svc.getSettings()).max_players, 0);
  });

  it('organizer override can go past the cap, but only after the over-the-cap confirm', async () => {
    await setCap(2);
    await yes(P.Ann);
    await yes(P.Bo);
    const admin = await login();
    let dash = await admin.get('/');
    assert.match(dash.text, /data-cap="2" data-headcount="2"/);
    assert.match(dash.text, /id="rsvp-editor-overcap"/);
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.match(appJs, /over the max of/, 'the dashboard asks before going over');

    // Without the confirm the server refuses.
    const blocked = await admin.post('/dashboard/rsvp/' + P.Cy.id, { _csrf: csrfFrom(dash.text), status: 'yes', party_size: '1' });
    assert.equal(blocked.res.status, 302);
    assert.equal(await svc.getRsvp(P.Cy.id, game.id), undefined);
    dash = await admin.get('/');
    assert.match(dash.text, /over the max of 2 players/);

    // Confirmed: Cy is in, past the cap, and the page says so.
    const ok = await admin.post('/dashboard/rsvp/' + P.Cy.id, { _csrf: csrfFrom(dash.text), status: 'yes', party_size: '1', over_cap_ok: '1' });
    assert.equal(ok.res.status, 302);
    assert.equal((await svc.getRsvp(P.Cy.id, game.id)).status, 'yes');
    dash = await admin.get('/');
    assert.match(dash.text, /<strong>3 of 2<\/strong> spots filled/);
    assert.match(dash.text, /Over the max/);
    // Existing Yeses stay and nobody else gets in.
    await assert.rejects(() => yes(P.Di), (err) => err.code === 'game_full');
  });
});
