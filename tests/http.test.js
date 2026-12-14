'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';

const setupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-setup-'));
process.env.SETUP_TOKEN_PATH = path.join(setupDir, 'setup-token.json');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase, resetDbHandle } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const { createApp, ASSET_VERSION } = require('../src/app');
const svc = require('../src/services');
const setupToken = require('../src/setup-token');
const auth = require('../src/auth');
const notify = require('../src/notify');
const { todayISO, addDaysISO } = require('../src/dates');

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
  async get(path) {
    const res = await fetch(base + path, { headers: { cookie: this.cookieHeader() }, redirect: 'manual' });
    this.store(res);
    return { res, text: await res.text() };
  }
  async getBuffer(path) {
    const res = await fetch(base + path, { headers: { cookie: this.cookieHeader() }, redirect: 'manual' });
    this.store(res);
    const buffer = Buffer.from(await res.arrayBuffer());
    return { res, buffer };
  }
  async post(path, data) {
    const body = data instanceof URLSearchParams ? data : new URLSearchParams(data);
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { cookie: this.cookieHeader(), 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      redirect: 'manual',
    });
    this.store(res);
    return { res, text: await res.text() };
  }
  async postJson(path, data) {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        cookie: this.cookieHeader(),
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'x-csrf-token': data._csrf || '',
      },
      body: new URLSearchParams(data).toString(),
      redirect: 'manual',
    });
    this.store(res);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  }
}

function csrfFrom(html) {
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(m, 'csrf token present');
  return m[1];
}

describe('HTTP flows', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_PASSWORD = 'test-password-123';
    await openTestDatabase();
    // config reads ADMIN_PASSWORD at require time; set it on config too
    require('../src/config').config.adminPassword = 'test-password-123';
    await seed();
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await closeTestDatabase();
  });

  it('redirects admin pages to login when signed out', async () => {
    const c = new Client();
    const { res } = await c.get('/players');
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^\/login/);
  });

  it('rejects a wrong password and accepts the right one', async () => {
    const c = new Client();
    let page = await c.get('/login');
    let { res } = await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'nope', next: '/' });
    assert.match(res.headers.get('location'), /^\/login/);

    page = await c.get('/login');
    ({ res } = await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' }));
    assert.equal(res.headers.get('location'), '/');
    const dash = await c.get('/');
    assert.equal(dash.res.status, 200);
    assert.match(dash.text, /Next game/);
    assert.match(dash.text, /Yes \(people, incl\. guests\)/);
    assert.match(dash.text, new RegExp('/static/styles\\.css\\?v=' + ASSET_VERSION));
    assert.match(dash.text, new RegExp('/static/app\\.js\\?v=' + ASSET_VERSION));
    const css = await c.get('/static/styles.css');
    assert.equal(css.res.status, 200);
    assert.match(css.text, /#whos-table th\.col-center/);
    assert.match(css.text, /#attendees-table th\.col-center/);
    assert.match(css.text, /text-align:\s*center\s*!important/);
    assert.match(css.text, /a:visited\s*,/);
    assert.match(css.text, /a\.host-phone:visited/);
    assert.match(css.text, /color:\s*var\(--felt-dark\)/);
    assert.doesNotMatch(css.text, /\ba\s*\{\s*color:\s*var\(--gold-light\)/);
  });

  it('admin can add, edit, and delete a player, and skip a Monday', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });

    page = await c.get('/players');
    await c.post('/players', { _csrf: csrfFrom(page.text), name: 'Lee', email: 'lee@example.com', phone: '', active: '1' });
    const lee = await svc.getPlayerByEmail('lee@example.com');
    assert.ok(lee);

    page = await c.get('/players?edit=' + lee.id);
    await c.post('/players/' + lee.id, { _csrf: csrfFrom(page.text), name: 'Lee R.', email: 'lee@example.com', phone: '555-0199', active: '1' });
    assert.equal((await svc.getPlayer(lee.id)).name, 'Lee R.');

    page = await c.get('/players');
    await c.post('/players/' + lee.id + '/delete', { _csrf: csrfFrom(page.text) });
    assert.equal(await svc.getPlayer(lee.id), undefined);

    const game = await svc.nextScheduledGame();
    const [y, m] = game.game_date.split('-');
    page = await c.get('/calendar?year=' + y + '&month=' + Number(m) + '&date=' + game.game_date);
    assert.match(page.text, /Skip selected Monday/);
    const skipped = await c.post('/calendar/skip', { _csrf: csrfFrom(page.text), date: game.game_date, year: y, month: Number(m) });
    assert.match(skipped.res.headers.get('location') || '', /#calendar/);
    assert.doesNotMatch(skipped.res.headers.get('location') || '', /[?&]date=/);
    assert.equal((await svc.getGameByDate(game.game_date)).status, 'skipped');
    page = await c.get('/calendar?year=' + y + '&month=' + Number(m) + '&date=' + game.game_date);
    await c.post('/calendar/restore', { _csrf: csrfFrom(page.text), date: game.game_date, year: y, month: Number(m) });
    assert.equal((await svc.getGameByDate(game.game_date)).status, 'scheduled');
  });

  it('player can RSVP via private token with no login and sees only public messages', async () => {
    const c = new Client();
    const chris = await svc.getPlayerByEmail('chris@example.com');
    let page = await c.get('/rsvp/' + chris.rsvp_token);
    assert.equal(page.res.status, 200);
    assert.match(page.text, /<strong>Game:<\/strong>/);
    assert.match(page.text, /<strong>Time:<\/strong> 7:30 PM–10:00 PM/);
    assert.doesNotMatch(page.text, /Time:[^<]*America\/Phoenix/);

    assert.match(page.text, /Add a guest or message/);
    assert.doesNotMatch(page.text, /Save RSVP/);
    assert.doesNotMatch(page.text, /Guests count toward/);
    assert.doesNotMatch(page.text, /no sign-in needed/);

    const { res } = await c.post('/rsvp/' + chris.rsvp_token, {
      _csrf: csrfFrom(page.text),
      choice: 'yes',
      party_size: '3',
      message: 'Bringing two',
      message_visibility: 'group',
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location') || '', /saved=1/);
    const game = await svc.nextScheduledGame();
    const r = await svc.getRsvp(chris.id, game.id);
    assert.equal(r.status, 'yes');
    assert.equal(r.party_size, 3);

    page = await c.get('/rsvp/' + chris.rsvp_token + '?saved=1');
    assert.match(page.text, /id="rsvp-status" value="yes"/);
    assert.match(page.text, />Saved</);

    const jsonSave = await c.postJson('/rsvp/' + chris.rsvp_token, {
      _csrf: csrfFrom(page.text),
      status: 'no',
    });
    assert.equal(jsonSave.res.status, 200);
    assert.equal(jsonSave.json && jsonSave.json.ok, true);
    assert.equal(jsonSave.json.rsvp.status, 'no');
    // Maybe was removed: it is refused and nothing changes.
    const maybeSave = await c.postJson('/rsvp/' + chris.rsvp_token, { _csrf: csrfFrom(page.text), status: 'maybe' });
    assert.equal(maybeSave.res.status, 400);
    assert.equal((await svc.getRsvp(chris.id, game.id)).status, 'no');
    // restore yes + public message for the who's-playing assertions below
    await svc.saveRsvp(chris.id, game.id, {
      status: 'yes',
      party_size: 3,
      message: 'Bringing two',
      message_visibility: 'group',
      notify: false,
    });

    page = await c.get('/rsvp/' + chris.rsvp_token);
    assert.match(page.text, /id="rsvp-status" value="yes"/);

    const whos = await c.get('/rsvp/' + chris.rsvp_token + '/whos');
    assert.match(whos.text, /Bringing two/);
    assert.match(whos.text, /Hosting as usual\./);
    assert.doesNotMatch(whos.text, /Might be late/); // organizer-only
    assert.doesNotMatch(page.text, /id="rsvp-game-venue"/);
    assert.doesNotMatch(page.text, /Not set \(set in Settings\)/);
    assert.doesNotMatch(whos.text, /id="whos-game-venue"/);
    assert.doesNotMatch(whos.text, /Not set/);
    assert.doesNotMatch(whos.text, /set in Settings/);
    assert.match(whos.text, /<th class="col-center" scope="col">Status</);
    assert.match(whos.text, /<th class="col-center" scope="col">Coming</);
    assert.doesNotMatch(whos.text, /<th class="col-center" scope="col">Player</);
    assert.doesNotMatch(whos.text, /<th class="col-center" scope="col">Public message</);
    assert.match(whos.text, /class="rsvp-cell-text is-yes"/);
  });

  it('rejects an unknown RSVP token', async () => {
    const c = new Client();
    const { res } = await c.get('/rsvp/not-a-real-token');
    assert.equal(res.status, 404);
  });

  it('sets the Secure cookie flag when the request is HTTPS behind a proxy', async () => {
    const res = await fetch(base + '/login', {
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.10' },
      redirect: 'manual',
    });
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const sid = set.find((c) => c.startsWith('poker_group.sid='));
    assert.ok(sid, 'session cookie is set');
    assert.match(sid, /Secure/i);
  });

  it('calendar, RSVP, and player pages reflect organizer phone-testing fixes', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });

    const header = await c.get('/');
    assert.doesNotMatch(header.text, /Nickel-dime Mondays/);
    assert.match(header.text, /<th class="col-center" scope="col">RSVP</);
    assert.match(header.text, /<th class="col-center" scope="col">Party size</);
    assert.doesNotMatch(header.text, /<th class="col-center" scope="col">Player</);
    assert.doesNotMatch(header.text, /<th class="col-center" scope="col">Message</);
    assert.match(header.text, /id="dash-game-venue"/);
    assert.match(header.text, /Not set \(<a href="\/settings#hosts">add a host in Settings<\/a>\)/);

    const players = await c.get('/players');
    assert.doesNotMatch(players.text, />New link</);
    assert.doesNotMatch(players.text, />RSVP link</);
    assert.match(players.text, /href="\/players\?edit=\d+#player-form"/);
    assert.match(players.text, /Temporary organizer/);

    const mike = await svc.getPlayerByEmail('mike@example.com');
    const edit = await c.get('/players?edit=' + mike.id);
    assert.doesNotMatch(edit.text, /Only needed if a link was forwarded or shared/);
    assert.doesNotMatch(edit.text, /Players already get this link/);
    assert.match(edit.text, /Create a new RSVP link/);
    assert.match(edit.text, /Copy RSVP link/);

    assert.doesNotMatch(header.text, /Run auto-cancel check now/);
    assert.match(header.text, /Cancel this game/);
    const settingsPage = await c.get('/settings');
    assert.match(settingsPage.text, /Testing tools/);
    assert.match(settingsPage.text, /href="\/settings\/backup"/);
    assert.match(settingsPage.text, /Download backup/);
    assert.match(settingsPage.text, /Test: run the 4 PM auto-cancel check now/);
    assert.match(settingsPage.text, /Hosts/);
    assert.doesNotMatch(settingsPage.text, /Default venue/);

    const cal = await c.get('/calendar?year=2026&month=9');
    assert.equal(cal.res.status, 200);
    assert.match(cal.text, /Yom Kippur/);

    const oldCal = await c.get('/calendar?year=2020&month=1');
    assert.match(oldCal.text, /class="[^"]*\bpast\b/);
    assert.doesNotMatch(oldCal.text, /href="\/calendar\?year=2020&amp;month=1&amp;date=2020-01-06#cal-details"/);

    const far = await c.get('/calendar?year=2027&month=12');
    assert.match(far.text, /#cal-details/);
    assert.match(far.text, /Hanukkah/);
    const selected = await c.get('/calendar?year=2027&month=12&date=2027-12-24#cal-details');
    assert.match(selected.text, /id="cal-details"/);
    assert.match(selected.text, /Hanukkah \(first night\)/);
    assert.match(selected.text, /Selected:/);

    const chris = await svc.getPlayerByEmail('chris@example.com');
    const rsvpAsAdmin = await c.get('/rsvp/' + chris.rsvp_token);
    assert.match(rsvpAsAdmin.text, /<title>RSVP — Poker Group<\/title>/);
    assert.doesNotMatch(rsvpAsAdmin.text, /RSVP — Poker Group — Poker Group/);
    assert.match(rsvpAsAdmin.text, /Back to dashboard/);

    const guest = new Client();
    const rsvpAsPlayer = await guest.get('/rsvp/' + chris.rsvp_token);
    assert.match(rsvpAsPlayer.text, /<title>RSVP — Poker Group<\/title>/);
    assert.doesNotMatch(rsvpAsPlayer.text, /Back to dashboard/);
    assert.doesNotMatch(rsvpAsPlayer.text, /Nickel-dime Mondays/);
  });


  it('lets the organizer override an RSVP, cancel a game, and reinstate it', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });

    page = await c.get('/settings');
    await c.post('/settings', {
      _csrf: csrfFrom(page.text),
      group_name: 'Poker Group',
      invite_weekday: '5',
      invite_time: '10:00',
      remind_weekday: '0',
      remind_time: '10:00',
      auto_cancel_enabled: '1',
      cutoff_time: '16:00',
      minimum_yes: '5',
      default_start_time: '19:00',
      default_end_time: '22:00',
    });

    page = await c.get('/settings');
    const addedHost = await c.post('/settings/hosts', {
      _csrf: csrfFrom(page.text),
      name: "Eric's house",
      address: '123 Felt St',
      phone: '480-555-1212',
      is_default: '1',
    });
    assert.equal(addedHost.res.status, 302);

    const sam = await svc.getPlayerByEmail('sam@example.com');
    page = await c.get('/');
    assert.match(page.text, /Eric&#39;s house|Eric's house/);
    assert.match(page.text, /123 Felt St/);
    assert.match(page.text, /480-555-1212/);
    assert.match(page.text, /tel:\+14805551212/);
    assert.match(page.text, /Where:/);
    assert.doesNotMatch(page.text, /Not set/);
    assert.match(page.text, /<th scope="col">Player</);
    assert.match(page.text, /<th class="col-center" scope="col">RSVP</);
    assert.match(page.text, /<th class="col-center" scope="col">Party size</);
    assert.match(page.text, /<th scope="col">Message</);
    assert.match(page.text, /class="rsvp-cell-btn/);
    assert.match(page.text, /id="rsvp-editor"/);
    assert.doesNotMatch(page.text, /class="rsvp-override"/);
    assert.doesNotMatch(page.text, /Update RSVP/);
    assert.match(page.text, new RegExp('data-player-id="' + sam.id + '"'));
    const override = await c.post('/dashboard/rsvp/' + sam.id, {
      _csrf: csrfFrom(page.text),
      status: 'yes',
      party_size: '2',
    });
    assert.equal(override.res.status, 302);
    assert.match(override.res.headers.get('location') || '', /#attendees/);
    page = await c.get('/');
    assert.match(page.text, /RSVP updated/);
    assert.doesNotMatch(page.text, /set by /);
    assert.match(page.text, /class="rsvp-cell-btn is-yes"/);

    const guest = new Client();
    const denied = await guest.post('/dashboard/rsvp/' + sam.id, { _csrf: 'nope', status: 'no', party_size: '1' });
    assert.equal(denied.res.status, 302);
    assert.match(denied.res.headers.get('location') || '', /\/login/);

    page = await c.get('/');
    const cancel = await c.post('/dashboard/cancel', { _csrf: csrfFrom(page.text), reason: 'Only two can make it' });
    assert.equal(cancel.res.status, 302);
    page = await c.get('/');
    assert.match(page.text, /Cancelled/);
    assert.match(page.text, /Reinstate game/);
    assert.doesNotMatch(page.text, /id="cancel-game-btn"/);
    assert.doesNotMatch(page.text, /class="rsvp-cell-btn/);
    assert.doesNotMatch(page.text, /id="rsvp-editor"/);

    const token = sam.rsvp_token;
    const rsvp = await guest.get('/rsvp/' + token);
    assert.match(rsvp.text, /Cancelled/);
    assert.match(rsvp.text, /Only two can make it/);
    assert.doesNotMatch(rsvp.text, /id="rsvp-form"/);
    assert.match(rsvp.text, /id="rsvp-game-venue"/);
    assert.match(rsvp.text, /Where:/);
    assert.match(rsvp.text, /Eric&#39;s house|Eric's house/);
    assert.match(rsvp.text, /123 Felt St/);
    assert.match(rsvp.text, /href="tel:\+14805551212"/);
    assert.match(rsvp.text, /480-555-1212/);
    const whos = await guest.get('/rsvp/' + token + '/whos');
    assert.match(whos.text, /Cancelled/);
    assert.match(whos.text, /Where:/);
    assert.match(whos.text, /id="whos-game-venue"/);
    assert.match(whos.text, /Eric&#39;s house|Eric's house/);
    assert.match(whos.text, /123 Felt St/);
    assert.match(whos.text, /href="tel:\+14805551212"/);
    assert.match(whos.text, /<th class="col-center" scope="col">Status</);
    assert.match(whos.text, /<th class="col-center" scope="col">Coming</);
    assert.match(whos.text, /class="rsvp-cell-text is-/);

    page = await c.get('/');
    const reinstate = await c.post('/dashboard/reinstate', { _csrf: csrfFrom(page.text) });
    assert.equal(reinstate.res.status, 302);
    page = await c.get('/');
    assert.match(page.text, /Cancel this game/);
    assert.doesNotMatch(page.text, /Reinstate game/);
    const rsvpAfter = await guest.get('/rsvp/' + token);
    assert.doesNotMatch(rsvpAfter.text, />Cancelled</);
    assert.match(rsvpAfter.text, /id="rsvp-form"/);
  });

  it('lets a temporary organizer change RSVPs and cancel, but not settings or players', async () => {
    const owner = new Client();
    let page = await owner.get('/login');
    await owner.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });

    const dave = await svc.getPlayerByEmail('dave@example.com');
    page = await owner.get('/players');
    const granted = await owner.post('/players/grant-organizer', {
      _csrf: csrfFrom(page.text),
      grant_player_id: String(dave.id),
      starts_on: todayISO(),
      ends_on: addDaysISO(todayISO(), 3),
    });
    assert.equal(granted.res.status, 302);
    page = await owner.get('/players');
    assert.match(page.text, /One-time setup link for Dave/);
    const link = page.text.match(/data-copy="([^"]+\/setup\/[^"]+)"/);
    assert.ok(link, 'setup link is shown');
    const setupUrl = link[1].replace(/&amp;/g, '&');
    const setupPath = setupUrl.slice(setupUrl.indexOf('/setup/'));

    const temp = new Client();
    page = await temp.get(setupPath);
    assert.match(page.text, /temporary organizer password/i);
    let { res } = await temp.post(setupPath, {
      _csrf: csrfFrom(page.text),
      email: 'dave@example.com',
      password: 'temp-dave-pass1',
      password_confirm: 'temp-dave-pass1',
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');

    page = await temp.get('/');
    assert.equal(page.res.status, 200);
    assert.match(page.text, /Temporary organizer: <strong>Dave<\/strong>/);
    assert.doesNotMatch(page.text, />Settings</);

    const settings = await temp.get('/settings');
    assert.equal(settings.res.status, 403);
    const deniedBackup = await temp.get('/settings/backup');
    assert.equal(deniedBackup.res.status, 403);

    const mike = await svc.getPlayerByEmail('mike@example.com');
    page = await temp.get('/players');
    assert.doesNotMatch(page.text, />Delete</);
    const del = await temp.post('/players/' + mike.id + '/delete', { _csrf: csrfFrom(page.text) });
    assert.equal(del.res.status, 403);
    assert.ok(await svc.getPlayer(mike.id));

    const sam = await svc.getPlayerByEmail('sam@example.com');
    page = await temp.get('/');
    assert.match(page.text, /class="rsvp-cell-btn/);
    const override = await temp.post('/dashboard/rsvp/' + sam.id, {
      _csrf: csrfFrom(page.text),
      status: 'no',
      party_size: '1',
    });
    assert.equal(override.res.status, 302);
    page = await temp.get('/');
    assert.match(page.text, /RSVP updated/);
    assert.doesNotMatch(page.text, /set by /);

    const deniedHost = await temp.post('/settings/hosts', {
      _csrf: csrfFrom(page.text),
      name: "Dave's house",
      address: '9 Oak',
      phone: '602-555-0100',
      is_default: '1',
    });
    assert.equal(deniedHost.res.status, 403);

    let ericHost = (await svc.listHosts()).find((h) => h.name === "Eric's house");
    if (!ericHost) {
      ericHost = await svc.createHost({
        name: "Eric's house",
        address: '123 Felt St',
        phone: '480-555-1212',
        is_default: 1,
      });
    }
    const daveHost = await svc.createHost({
      name: "Dave's house",
      address: '9 Oak Ave',
      phone: '602-555-0100',
    });
    page = await temp.get('/');
    const switched = await temp.post('/dashboard/host', {
      _csrf: csrfFrom(page.text),
      host_id: String(daveHost.id),
    });
    assert.equal(switched.res.status, 302);
    const facing = await svc.nextPlayerFacingGame();
    assert.equal(Number(facing.host_id), daveHost.id);
    page = await temp.get('/');
    assert.match(page.text, /Dave&#39;s house|Dave's house/);
    assert.match(page.text, /9 Oak Ave/);
    assert.match(page.text, /tel:\+16025550100/);
    const guestWhos = new Client();
    const samToken = sam.rsvp_token;
    const playerPage = await guestWhos.get('/rsvp/' + samToken);
    assert.match(playerPage.text, /Dave&#39;s house|Dave's house/);
    assert.match(playerPage.text, /href="tel:\+16025550100"/);

    const cancel = await temp.post('/dashboard/cancel', { _csrf: csrfFrom(page.text), reason: 'Need a new venue' });
    assert.equal(cancel.res.status, 302);
    page = await temp.get('/');
    assert.match(page.text, /Reinstate game/);
    await temp.post('/dashboard/reinstate', { _csrf: csrfFrom(page.text) });

    const game = await svc.nextScheduledGame();
    const [y, m] = game.game_date.split('-');
    page = await temp.get('/calendar?year=' + y + '&month=' + Number(m) + '&date=' + game.game_date);
    const times = await temp.post('/calendar/times', {
      _csrf: csrfFrom(page.text),
      date: game.game_date,
      year: y,
      month: Number(m),
      night_start: '18:30',
      night_end: '22:30',
      host_id: 'custom',
      venue: "Pat's patio",
    });
    assert.equal(times.res.status, 302);
    const afterTimes = await svc.getGameByDate(game.game_date);
    assert.equal(afterTimes.venue, "Pat's patio");
    assert.equal(afterTimes.host_id, null);

    page = await owner.get('/players');
    const grantRow = (await svc.listGrants()).find((g) => g.player_name === 'Dave' && (g.status === 'active' || g.status === 'upcoming'));
    assert.ok(grantRow);
    await owner.post('/players/grants/' + grantRow.id + '/revoke', { _csrf: csrfFrom(page.text) });
    const after = new Client();
    page = await after.get('/login');
    ({ res } = await after.post('/login', {
      _csrf: csrfFrom(page.text),
      email: 'dave@example.com',
      password: 'temp-dave-pass1',
      next: '/',
    }));
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location') || '', /\/login/);
  });

  it('saves an RSVP from an email Yes/No link', async () => {
    const sam = await svc.getPlayerByEmail('sam@example.com');
    const c = new Client();
    const { res } = await c.get('/rsvp/' + sam.rsvp_token + '?choice=yes');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/rsvp/' + sam.rsvp_token + '?saved=1');
    const page = await c.get('/rsvp/' + sam.rsvp_token + '?saved=1');
    assert.equal(page.res.status, 200);
    assert.match(page.text, />✓ Yes</);
    assert.match(page.text, />Saved</);
    const game = await svc.nextScheduledGame();
    const row = await svc.getRsvp(sam.id, game.id);
    assert.equal(row.status, 'yes');
  });

  it('sends a test email from Settings and reports Resend errors', async () => {
    const c = new Client();
    const denied = await c.post('/settings/test-email', { _csrf: 'x' });
    assert.equal(denied.res.status, 302);
    assert.match(denied.res.headers.get('location') || '', /\/login/);

    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    page = await c.get('/settings');
    assert.match(page.text, /Send test email to me/);
    const logged = await c.post('/settings/test-email', { _csrf: csrfFrom(page.text) });
    assert.equal(logged.res.status, 302);
    page = await c.get('/settings');
    assert.match(page.text, /example\.com|Test email logged|EMAIL_PROVIDER=resend/);

    const prev = {
      EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      EMAIL_FROM: process.env.EMAIL_FROM,
      EMAIL_TEST_TO: process.env.EMAIL_TEST_TO,
    };
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.EMAIL_FROM = 'Poker Group <rsvp@myfavoritehand.com>';
    process.env.EMAIL_TEST_TO = 'eric.inbox@myfavoritehand.com';
    notify.setPaceDelay(0);
    notify.setRetryDelays([0, 0, 0]);
    notify.resetPace();
    const calls = [];
    notify.setFetch(async (url, opts) => {
      calls.push({ url, opts });
      return { ok: false, status: 403, async text() { return JSON.stringify({ message: 'domain is not verified' }); } };
    });
    page = await c.get('/settings');
    const failed = await c.post('/settings/test-email', { _csrf: csrfFrom(page.text) });
    assert.equal(failed.res.status, 302);
    page = await c.get('/settings');
    assert.match(page.text, /domain is not verified/);
    assert.match(page.text, /log-list/);
    assert.match(page.text, />Details</);
    assert.match(page.text, /html omitted/);
    assert.doesNotMatch(page.text, /border-radius:14px/);
    assert.equal(calls.length, 1);
    const body = JSON.parse(calls[0].opts.body);
    assert.deepEqual(body.to, ['eric.inbox@myfavoritehand.com']);
    assert.match(body.subject, /TEST -> eric@example.com/);
    notify.setFetch();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('sends a test announcement to one address and preserves the draft', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    page = await c.get('/announce');
    assert.equal(page.res.status, 200);
    assert.match(page.text, /Specific players/);
    assert.match(page.text, /name="test_email"/);
    assert.match(page.text, /value="eric@example.com"/);
    assert.match(page.text, /Send test/);

    const before = await require('../src/db').getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));
    const sent = await c.post('/announce/test', {
      _csrf: csrfFrom(page.text),
      audience: 'yes',
      subject: 'Goodbye Punchbowl',
      body: 'Time to retire the old invites.',
      test_email: 'eric.inbox@myfavoritehand.com',
    });
    assert.equal(sent.res.status, 302);
    const loc = sent.res.headers.get('location');
    assert.match(loc, /^\/announce\?/);
    const decoded = decodeURIComponent(loc.replace(/\+/g, ' '));
    assert.match(decoded, /subject=Goodbye Punchbowl/);
    assert.match(decoded, /body=Time to retire the old invites/);
    assert.match(decoded, /test_email=eric.inbox@myfavoritehand.com/);

    const again = await c.get(loc);
    assert.equal(again.res.status, 200);
    assert.match(again.text, /Goodbye Punchbowl/);
    assert.match(again.text, /Time to retire the old invites/);
    assert.match(again.text, /value="eric.inbox@myfavoritehand.com"/);
    assert.match(again.text, /Test announcement sent/);

    const logs = await require('../src/db').getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].to, 'eric.inbox@myfavoritehand.com');
    assert.match(fresh[0].subject, /Goodbye Punchbowl/);
    assert.match(String(fresh[0].text), /Time to retire the old invites/);
    assert.equal(fresh[0].meta && fresh[0].meta.kind, 'announcement_test');
  });

  it('sends an announcement only to specific selected players', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    page = await c.get('/announce');
    const mike = await svc.getPlayerByEmail('mike@example.com');
    const dave = await svc.getPlayerByEmail('dave@example.com');
    const before = await require('../src/db').getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const beforeIds = new Set(before.map((l) => l.id));
    const body = new URLSearchParams();
    body.set('_csrf', csrfFrom(page.text));
    body.set('audience', 'selected');
    body.set('subject', 'Just Mike and Dave');
    body.set('body', 'See you Monday.');
    body.append('player_ids', String(mike.id));
    body.append('player_ids', String(dave.id));
    const sent = await c.post('/announce/send', body);
    assert.equal(sent.res.status, 302);
    assert.equal(sent.res.headers.get('location'), '/announce');
    const again = await c.get('/announce');
    assert.match(again.text, /Announcement sent/);
    assert.match(again.text, /Just Mike and Dave/);
    const logs = await require('../src/db').getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
    const fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
    assert.deepEqual(fresh.map((p) => p.to).sort(), ['dave@example.com', 'mike@example.com']);
    assert.ok(fresh.every((p) => p.meta && p.meta.kind === 'announcement'));
  });

  it('rejects a specific-player announcement when nobody is checked', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    page = await c.get('/announce');
    const sent = await c.post('/announce/send', {
      _csrf: csrfFrom(page.text),
      audience: 'selected',
      subject: 'Empty list',
      body: 'Should not go out.',
    });
    assert.equal(sent.res.status, 302);
    const loc = sent.res.headers.get('location');
    assert.match(loc, /^\/announce\?/);
    const decoded = decodeURIComponent(loc.replace(/\+/g, ' '));
    assert.match(decoded, /audience=selected/);
    assert.match(decoded, /subject=Empty list/);
    assert.match(decoded, /body=Should not go out/);
    const again = await c.get(loc);
    assert.match(again.text, /Select at least one player/);
    assert.match(again.text, /Empty list/);
    assert.match(again.text, /Should not go out/);
    assert.match(again.text, /No players selected/);
  });

  it('preserves subject, body, and selected recipients on preview', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    page = await c.get('/announce');
    const chris = await svc.getPlayerByEmail('chris@example.com');
    const body = new URLSearchParams();
    body.set('_csrf', csrfFrom(page.text));
    body.set('audience', 'selected');
    body.set('subject', 'Preview keepers');
    body.set('body', 'Still here after preview.');
    body.set('test_email', 'eric@example.com');
    body.append('player_ids', String(chris.id));
    const previewed = await c.post('/announce/preview', body);
    assert.equal(previewed.res.status, 302);
    const loc = previewed.res.headers.get('location');
    const again = await c.get(loc);
    assert.equal(again.res.status, 200);
    assert.match(again.text, /Preview keepers/);
    assert.match(again.text, /Still here after preview/);
    assert.match(again.text, /value="eric@example.com"/);
    assert.match(again.text, new RegExp('name="player_ids" value="' + chris.id + '"[^>]*checked'));
    assert.match(again.text, /Chris · chris@example.com/);
    assert.match(again.text, /<strong>1<\/strong> recipient/);
  });

  it('pre-fills announcement subject, body, and audience from the query string', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    const params = new URLSearchParams({
      audience: 'all',
      subject: 'No poker this Monday (Monday, March 22, 2027)',
      body: "Hi everyone,\n\nQuick heads-up that we're off this Monday, Monday, March 22, 2027 (Holiday: Purim).\n\nSee you next time!",
    });
    page = await c.get('/announce?' + params.toString());
    assert.equal(page.res.status, 200);
    assert.match(page.text, /No poker this Monday \(Monday, March 22, 2027\)/);
    assert.match(page.text, /we&#39;re off this Monday, Monday, March 22, 2027/);
    assert.match(page.text, /value="all"[^>]*selected|selected[^>]*value="all"/);
    assert.match(page.text, /Everyone in the group/);
  });

  it('uses the settings group name in the header, RSVP page, and email', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    await svc.updateSettings({ group_name: 'Monday Night Cards' });
    try {
      const dash = await c.get('/');
      assert.equal(dash.res.status, 200);
      assert.match(dash.text, /<h1>Monday Night Cards<\/h1>/);
      assert.match(dash.text, /<title>Dashboard — Monday Night Cards<\/title>/);
      assert.match(dash.text, /Monday Night Cards · Times are America\/Phoenix/);

      const login = await new Client().get('/login');
      assert.match(login.text, /<h1>Monday Night Cards<\/h1>/);
      assert.match(login.text, /Sign in to manage Monday Night Cards/);

      const chris = await svc.getPlayerByEmail('chris@example.com');
      const rsvp = await c.get('/rsvp/' + chris.rsvp_token);
      assert.equal(rsvp.res.status, 200);
      assert.match(rsvp.text, /<title>RSVP — Monday Night Cards<\/title>/);
      assert.match(rsvp.text, /<h1>Monday Night Cards<\/h1>/);
      assert.match(rsvp.text, /Everyone in Monday Night Cards/);

      const whos = await c.get('/rsvp/' + chris.rsvp_token + '/whos');
      assert.equal(whos.res.status, 200);
      assert.match(whos.text, /<title>Who(&#39;|')s playing — Monday Night Cards<\/title>/);
      assert.match(whos.text, /<h1>Monday Night Cards<\/h1>/);

      const before = await require('../src/db').getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
      const beforeIds = new Set(before.map((l) => l.id));
      const sent = await svc.sendTestAnnouncement({
        to: 'eric.inbox@myfavoritehand.com',
        subject: '',
        body: 'Checking the new group name.',
      });
      assert.match(sent.subject, /Monday Night Cards update/);
      const logs = await require('../src/db').getDb().all("SELECT * FROM job_logs WHERE job_type = 'email'");
      const fresh = logs.filter((l) => !beforeIds.has(l.id)).map((l) => JSON.parse(l.payload));
      assert.equal(fresh.length, 1);
      assert.match(fresh[0].subject, /Monday Night Cards update/);
      assert.match(String(fresh[0].text), /Checking the new group name/);
      assert.match(String(fresh[0].html), />Monday Night Cards<\/td>/);
    } finally {
      await svc.updateSettings({ group_name: 'Poker Group' });
    }
  });

  it('schedules an announcement and can cancel it from the page', async () => {
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    page = await c.get('/announce');
    assert.match(page.text, /Send later \(Arizona time\)/);
    assert.match(page.text, /Send now/);
    const sent = await c.post('/announce/schedule', {
      _csrf: csrfFrom(page.text),
      audience: 'all',
      subject: 'Friday heads-up',
      body: 'This will go out later.',
      send_at_local: '2027-12-03T09:00',
    });
    assert.equal(sent.res.status, 302);
    const loc = sent.res.headers.get('location');
    assert.equal(loc, '/announce');
    page = await c.get(loc);
    assert.match(page.text, /Scheduled/);
    assert.match(page.text, /Friday heads-up/);
    assert.match(page.text, /Fri, Dec 3 at 9:00 AM/);
    assert.match(page.text, /Scheduled announcement|Scheduled for/);
    const cancelPath = page.text.match(/action="\/announce\/scheduled\/(\d+)\/cancel"/);
    assert.ok(cancelPath, 'cancel form present');
    const cancelled = await c.post('/announce/scheduled/' + cancelPath[1] + '/cancel', { _csrf: csrfFrom(page.text) });
    assert.equal(cancelled.res.status, 302);
    page = await c.get('/announce');
    assert.match(page.text, /cancelled/i);
    assert.doesNotMatch(page.text, /Friday heads-up/);
  });

  it('lets the organizer download a SQLite backup and denies everyone else', async () => {
    const guest = new Client();
    const denied = await guest.get('/settings/backup');
    assert.equal(denied.res.status, 302);
    assert.match(denied.res.headers.get('location') || '', /\/login/);

    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
    const downloaded = await c.getBuffer('/settings/backup');
    assert.equal(downloaded.res.status, 200);
    const disposition = downloaded.res.headers.get('content-disposition') || '';
    assert.match(disposition, /attachment/);
    assert.match(disposition, /filename="poker-group-backup-\d{4}-\d{2}-\d{2}-\d{4}\.db"/);
    assert.equal(downloaded.buffer.slice(0, 15).toString('utf8'), 'SQLite format 3');

    const tmp = path.join(os.tmpdir(), 'poker-dl-' + Date.now() + '.db');
    fs.writeFileSync(tmp, downloaded.buffer);
    try {
      const { DatabaseSync } = require('node:sqlite');
      const copy = new DatabaseSync(tmp, { readOnly: true });
      const admin = copy.prepare('SELECT email FROM admin_users WHERE email = ?').get('eric@example.com');
      assert.ok(admin);
      const players = copy.prepare('SELECT COUNT(*) AS n FROM players').get();
      assert.ok(players.n >= 1);
      copy.close();
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  it('lets the organizer resend this week\'s invite to one player', async () => {
    const { getDb } = require('../src/db');
    const c = new Client();
    let page = await c.get('/login');
    await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });

    page = await c.get('/players');
    await c.post('/players', {
      _csrf: csrfFrom(page.text),
      name: 'Riley Resend',
      email: 'riley.http@gmail.com',
      phone: '',
      active: '1',
    });
    const riley = await svc.getPlayerByEmail('riley.http@gmail.com');
    assert.ok(riley);

    page = await c.get('/');
    assert.match(page.text, /<th scope="col">Message</);
    // Riley hasn't been emailed an invite for this game yet, so the button offers to send the first one.
    assert.match(page.text, new RegExp('/dashboard/resend-invite/' + riley.id));
    assert.match(page.text, /Send this week(?:'|\\'|&#39;|&apos;)s invite to Riley Resend\?/);
    assert.doesNotMatch(page.text, /Resend this week(?:'|\\'|&#39;|&apos;)s invite to Riley Resend\?/);

    const emailsBefore = await getDb().all("SELECT id FROM job_logs WHERE job_type = 'email'");
    const game = await svc.nextPlayerFacingGame();
    const claimedBefore = await svc.jobRunExists('invite', game.id);

    const sent = await c.post('/dashboard/resend-invite/' + riley.id, { _csrf: csrfFrom(page.text) });
    assert.equal(sent.res.status, 302);
    assert.match(sent.res.headers.get('location') || '', /#attendees/);
    page = await c.get('/');
    assert.match(page.text, /Invite sent to Riley Resend\./);
    assert.match(page.text, /Resend this week(?:'|\\'|&#39;|&apos;)s invite to Riley Resend\?/);

    const emailsAfter = await getDb().all("SELECT * FROM job_logs WHERE job_type = 'email' ORDER BY id");
    const fresh = emailsAfter.filter((row) => !emailsBefore.some((b) => b.id === row.id));
    assert.equal(fresh.length, 1);
    const payload = JSON.parse(fresh[0].payload);
    assert.equal(payload.to, 'riley.http@gmail.com');
    assert.equal(payload.meta.kind, 'invite');
    assert.equal(payload.meta.playerId, riley.id);
    assert.equal(await svc.jobRunExists('invite', game.id), claimedBefore);

    const guest = new Client();
    const denied = await guest.post('/dashboard/resend-invite/' + riley.id, { _csrf: 'nope' });
    assert.equal(denied.res.status, 302);
    assert.match(denied.res.headers.get('location') || '', /\/login/);
  });

  it('lets the organizer set a password through a one-time setup link'
, async () => {

    const created = await setupToken.ensureSetupToken({ force: true });
    assert.ok(created.token);
    const token = created.token;
    const c = new Client();

    const missing = await c.get('/setup/not-a-real-token');
    assert.equal(missing.res.status, 404);

    let page = await c.get('/setup/' + token);
    assert.equal(page.res.status, 200);
    assert.match(page.text, /Set your organizer password/);
    assert.match(page.text, /value="eric@example.com"/);

    let { res } = await c.post('/setup/' + token, {
      _csrf: csrfFrom(page.text),
      email: 'eric@example.com',
      password: 'short',
      password_confirm: 'short',
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), new RegExp('/setup/' + token));
    page = await c.get('/setup/' + token);
    assert.match(page.text, /at least 8 characters/);

    page = await c.get('/setup/' + token);
    ({ res } = await c.post('/setup/' + token, {
      _csrf: csrfFrom(page.text),
      email: 'not-an-email',
      password: 'good-password-1',
      password_confirm: 'good-password-1',
    }));
    assert.equal(res.status, 302);
    page = await c.get('/setup/' + token);
    assert.match(page.text, /valid email/);

    page = await c.get('/setup/' + token);
    ({ res } = await c.post('/setup/' + token, {
      _csrf: csrfFrom(page.text),
      email: 'eric@example.com',
      password: 'good-password-1',
      password_confirm: 'mismatch-password',
    }));
    assert.equal(res.status, 302);
    page = await c.get('/setup/' + token);
    assert.match(page.text, /do not match/);

    // Token must still be usable after validation failures.
    page = await c.get('/setup/' + token);
    ({ res } = await c.post('/setup/' + token, {
      _csrf: csrfFrom(page.text),
      email: 'eric.organizer@example.com',
      password: 'new-organizer-pass',
      password_confirm: 'new-organizer-pass',
    }));
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');

    const dash = await c.get('/');
    assert.equal(dash.res.status, 200);
    assert.match(dash.text, /Next game/);

    const reused = await c.get('/setup/' + token);
    assert.equal(reused.res.status, 404);
    assert.match(reused.text, /already been used/);

    const admin = await auth.getAdminByEmail('eric.organizer@example.com');
    assert.ok(admin);

    const other = new Client();
    page = await other.get('/login');
    ({ res } = await other.post('/login', {
      _csrf: csrfFrom(page.text),
      email: 'eric.organizer@example.com',
      password: 'new-organizer-pass',
      next: '/',
    }));
    assert.equal(res.headers.get('location'), '/');
  });

  it('hides the test-site banner unless TEST_MODE=1', async () => {
    const prev = process.env.TEST_MODE;
    delete process.env.TEST_MODE;
    const c = new Client();
    const login = await c.get('/login');
    assert.equal(login.res.status, 200);
    assert.doesNotMatch(login.text, /TEST SITE/);
    assert.doesNotMatch(login.text, /sample data/i);
    assert.doesNotMatch(login.text, /nothing is emailed/i);
    assert.doesNotMatch(login.text, /only logged, never sent/i);
    assert.doesNotMatch(login.text, /Phase 1/);
    assert.doesNotMatch(login.text, /demo-banner/);
    assert.doesNotMatch(login.text, /class="test-mode"/);
    assert.doesNotMatch(login.text, /value="eric@example.com"/);

    const chris = await svc.getPlayerByEmail('chris@example.com');
    const rsvp = await c.get('/rsvp/' + chris.rsvp_token);
    assert.equal(rsvp.res.status, 200);
    assert.doesNotMatch(rsvp.text, /TEST SITE/);
    assert.doesNotMatch(rsvp.text, /Phase 1/);
    assert.doesNotMatch(rsvp.text, /demo-banner/);

    process.env.TEST_MODE = '1';
    const shown = await c.get('/login');
    assert.equal(shown.res.status, 200);
    assert.match(shown.text, /TEST SITE: sample data, nothing is emailed/);
    assert.match(shown.text, /class="demo-banner"/);
    assert.match(shown.text, /class="test-mode"/);
    assert.match(shown.text, /Test site/);
    assert.match(shown.text, /value="eric@example.com"/);
    if (prev === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = prev;
  });

});
