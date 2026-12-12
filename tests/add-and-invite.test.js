'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-password-123';

const setupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-add-invite-'));
process.env.SETUP_TOKEN_PATH = path.join(setupDir, 'setup-token.json');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { getDb } = require('../src/db');
const { seed } = require('../src/seed');
const { openTestDatabase, closeTestDatabase } = require('./db-helper');
const { createApp } = require('../src/app');
const svc = require('../src/services');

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

async function inviteEmailsTo(email, gameId) {
  const rows = await getDb().all("SELECT payload FROM job_logs WHERE job_type = 'email'");
  return rows
    .map((r) => JSON.parse(r.payload))
    .filter((p) => p.meta && p.meta.kind === 'invite' && p.to === email && (gameId == null || Number(p.meta.gameId) === Number(gameId)));
}

async function login() {
  const c = new Client();
  const page = await c.get('/login');
  await c.post('/login', { _csrf: csrfFrom(page.text), email: 'eric@example.com', password: 'test-password-123', next: '/' });
  return c;
}

async function addAndInvite(c, fields) {
  const page = await c.get('/players');
  const out = await c.post('/players', { _csrf: csrfFrom(page.text), phone: '', active: '1', action: 'add_and_invite', ...fields });
  assert.equal(out.res.status, 302);
  return await c.get('/players');
}

describe('Add & send invite for a new player', () => {
  let client;
  let week;

  before(async () => {
    await openTestDatabase();
    require('../src/config').config.adminPassword = 'test-password-123';
    await seed();
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port;
    client = await login();
    week = await svc.thisWeeksMondayGame();
    await getDb().run("UPDATE game_nights SET status = 'scheduled' WHERE id = ?", [week.id]);
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await closeTestDatabase();
  });

  it('shows the Add & send invite button with a confirm when this week\'s game is on', async () => {
    const page = await client.get('/players');
    assert.match(page.text, /name="action" value="add_and_invite"/);
    assert.match(page.text, /Add &amp; send invite/);
    assert.match(page.text, /confirm\(&quot;Add this player and send this week/);
  });

  it('adds the player and emails them this week\'s invite in one step', async () => {
    const page = await addAndInvite(client, { name: 'Newbie Ned', email: 'ned.new@gmail.com' });
    const ned = await svc.getPlayerByEmail('ned.new@gmail.com');
    assert.ok(ned, 'player created');
    assert.match(page.text, /Added Newbie Ned and sent this week&#39;s invite\./);
    const mails = await inviteEmailsTo('ned.new@gmail.com', week.id);
    assert.equal(mails.length, 1);
    assert.ok(mails[0].text.includes(svc.rsvpUrl(ned)));
  });

  it('plain Add player still only adds, without an invite', async () => {
    const page = await client.get('/players');
    await client.post('/players', { _csrf: csrfFrom(page.text), name: 'Plain Pat', email: 'pat.plain@gmail.com', phone: '', active: '1' });
    assert.ok(await svc.getPlayerByEmail('pat.plain@gmail.com'));
    assert.equal((await inviteEmailsTo('pat.plain@gmail.com')).length, 0);
  });

  it('gives a clear error and adds nobody when the email is missing or invalid', async () => {
    let page = await addAndInvite(client, { name: 'No Mail', email: '' });
    assert.match(page.text, /Enter an email address to add the player and send an invite\./);
    page = await addAndInvite(client, { name: 'Bad Mail', email: 'not-an-email' });
    assert.match(page.text, /Enter a valid email address to add the player and send an invite\./);
    const rows = await getDb().all("SELECT id FROM players WHERE name IN ('No Mail', 'Bad Mail')");
    assert.equal(rows.length, 0);
  });

  it('still adds the player when the email is a duplicate, and says why', async () => {
    const page = await addAndInvite(client, { name: 'Ned Again', email: 'ned.new@gmail.com' });
    assert.match(page.text, /already exists/);
    assert.equal((await inviteEmailsTo('ned.new@gmail.com')).length, 1);
  });

  it('adds the player but sends nothing when this week\'s game is skipped', async () => {
    await svc.skipGame(week.game_date, 'Test skip');
    try {
      let page = await client.get('/players');
      assert.doesNotMatch(page.text, /add_and_invite/, 'button hidden when this week is skipped');
      page = await addAndInvite(client, { name: 'Skip Sam', email: 'sam.skip@gmail.com' });
      assert.ok(await svc.getPlayerByEmail('sam.skip@gmail.com'));
      assert.match(page.text, /Player added\. Invite not sent: this week&#39;s game is skipped\./);
      assert.equal((await inviteEmailsTo('sam.skip@gmail.com')).length, 0);
    } finally {
      await svc.restoreGame(week.game_date);
    }
  });

  it('adds the player but sends nothing when this week\'s game is cancelled', async () => {
    await getDb().run("UPDATE game_nights SET status = 'cancelled' WHERE id = ?", [week.id]);
    try {
      let page = await client.get('/players');
      assert.doesNotMatch(page.text, /add_and_invite/, 'button hidden when this week is cancelled');
      page = await addAndInvite(client, { name: 'Cancel Cal', email: 'cal.cancel@gmail.com' });
      assert.ok(await svc.getPlayerByEmail('cal.cancel@gmail.com'));
      assert.match(page.text, /Player added\. Invite not sent: this week&#39;s game is cancelled\./);
      assert.equal((await inviteEmailsTo('cal.cancel@gmail.com')).length, 0);
    } finally {
      await getDb().run("UPDATE game_nights SET status = 'scheduled' WHERE id = ?", [week.id]);
    }
  });

  it('adds an inactive player without sending an invite', async () => {
    const page = await addAndInvite(client, { name: 'Idle Ivy', email: 'ivy.idle@gmail.com', active: '0' });
    assert.ok(await svc.getPlayerByEmail('ivy.idle@gmail.com'));
    assert.match(page.text, /Player added\. Invite not sent: Idle Ivy is not an active player\./);
    assert.equal((await inviteEmailsTo('ivy.idle@gmail.com')).length, 0);
  });

  it('does not show the button while editing a player', async () => {
    const ned = await svc.getPlayerByEmail('ned.new@gmail.com');
    const page = await client.get('/players?edit=' + ned.id);
    assert.doesNotMatch(page.text, /add_and_invite/);
  });

  it('dashboard says Send invite until the player was emailed, then Resend invite', async () => {
    const fresh = await svc.createPlayer({ name: 'Later Lou', email: 'lou.later@gmail.com' });
    const game = await svc.nextPlayerFacingGame();
    assert.equal(game.id, week.id);
    let page = await client.get('/');
    const rowFor = (html, id) => {
      const i = html.indexOf('/dashboard/resend-invite/' + id + '"');
      assert.ok(i >= 0, 'row for player ' + id);
      return html.slice(i, html.indexOf('</form>', i));
    };
    let row = rowFor(page.text, fresh.id);
    assert.match(row, />Send invite</);
    assert.match(row, /Send this week(&#39;|')s invite to Later Lou\?/);

    const ned = await svc.getPlayerByEmail('ned.new@gmail.com');
    row = rowFor(page.text, ned.id);
    assert.match(row, />Resend invite</);
    assert.match(row, /Resend this week(&#39;|')s invite to Newbie Ned/);

    await client.post('/dashboard/resend-invite/' + fresh.id, { _csrf: csrfFrom(page.text) });
    page = await client.get('/');
    row = rowFor(page.text, fresh.id);
    assert.match(row, />Resend invite</);
  });

  it('the Friday invite job flips everyone to Resend invite', async () => {
    const ids = await svc.invitedPlayerIdsForGame(week);
    await svc.runInviteJob(new Date(), { force: true });
    const after = await svc.invitedPlayerIdsForGame(week);
    const active = await svc.listPlayers({ includeInactive: false });
    for (const p of active) {
      if (/@example\.com$/i.test(p.email)) continue; // sample addresses are skipped, not emailed
      assert.ok(after.has(Number(p.id)), p.name + ' counted as invited');
    }
    assert.ok(after.size >= ids.size);
  });
});
