'use strict';

const { getDb, nowIso } = require('./db');
const { randomToken } = require('./crypto-util');
const { holidayOnDate } = require('./holidays');
const {
  todayISO,
  upcomingMondayOnOrAfter,
  addDaysISO,
  weekdayUTC,
  formatNiceDate,
  formatShortDate,
  formatEventDay,
  formatTime12,
  phoenixDateTime,
  parsePhoenixLocalDateTime,
  formatPhoenixDateTimeLabel,
  daysInMonth,
} = require('./dates');
const notify = require('./notify');
const mail = require('./email-templates');
const { config } = require('./config');

const DEFAULT_SETTINGS = {
  id: 1,
  group_name: 'Poker Group',
  invite_weekday: 5,
  invite_time: '10:00',
  remind_weekday: 0,
  remind_time: '10:00',
  auto_cancel_enabled: 1,
  cutoff_time: '16:00',
  minimum_yes: 5,
  default_start_time: '19:30',
  default_end_time: '22:00',
  timezone: 'America/Phoenix',
  default_venue: '',
  max_players: 0,
};

function bool01(v) {
  if (v === true || v === 1 || v === '1' || v === 'on' || v === 'true') return 1;
  return 0;
}

async function ensureSettings() {
  const db = getDb();
  const row = await db.get('SELECT * FROM settings WHERE id = 1');
  if (row) return normalizeSettings(row);
  await db.run(
    `INSERT INTO settings (
      id, group_name, invite_weekday, invite_time, remind_weekday, remind_time,
      auto_cancel_enabled, cutoff_time, minimum_yes, default_start_time, default_end_time, timezone, default_venue
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO NOTHING`,
    [
      1,
      DEFAULT_SETTINGS.group_name,
      DEFAULT_SETTINGS.invite_weekday,
      DEFAULT_SETTINGS.invite_time,
      DEFAULT_SETTINGS.remind_weekday,
      DEFAULT_SETTINGS.remind_time,
      DEFAULT_SETTINGS.auto_cancel_enabled,
      DEFAULT_SETTINGS.cutoff_time,
      DEFAULT_SETTINGS.minimum_yes,
      DEFAULT_SETTINGS.default_start_time,
      DEFAULT_SETTINGS.default_end_time,
      DEFAULT_SETTINGS.timezone,
      DEFAULT_SETTINGS.default_venue,
    ]
  );
  return { ...DEFAULT_SETTINGS };
}

function normalizeSettings(row) {
  return {
    ...row,
    invite_weekday: Number(row.invite_weekday),
    remind_weekday: Number(row.remind_weekday),
    auto_cancel_enabled: Number(row.auto_cancel_enabled) === 1,
    minimum_yes: Number(row.minimum_yes),
    default_venue: row.default_venue != null ? String(row.default_venue) : '',
    max_players: Number(row.max_players) || 0,
  };
}

async function getSettings() {
  return await ensureSettings();
}

async function updateSettings(patch) {
  const cur = await ensureSettings();
  const next = {
    group_name: patch.group_name != null ? String(patch.group_name).trim() || 'Poker Group' : cur.group_name,
    invite_weekday: numOr(patch.invite_weekday, cur.invite_weekday),
    invite_time: patch.invite_time || cur.invite_time,
    remind_weekday: numOr(patch.remind_weekday, cur.remind_weekday),
    remind_time: patch.remind_time || cur.remind_time,
    auto_cancel_enabled: patch.auto_cancel_enabled == null ? bool01(cur.auto_cancel_enabled) : bool01(patch.auto_cancel_enabled),
    cutoff_time: patch.cutoff_time || cur.cutoff_time,
    minimum_yes: numOr(patch.minimum_yes, cur.minimum_yes),
    default_start_time: patch.default_start_time || cur.default_start_time,
    default_end_time: patch.default_end_time || cur.default_end_time,
    timezone: 'America/Phoenix',
    default_venue: patch.default_venue != null ? String(patch.default_venue).trim() : cur.default_venue,
    max_players: parseMaxPlayers(patch.max_players, cur.max_players),
  };
  await getDb().run(
    `UPDATE settings SET group_name=?, invite_weekday=?, invite_time=?, remind_weekday=?, remind_time=?,
      auto_cancel_enabled=?, cutoff_time=?, minimum_yes=?, default_start_time=?, default_end_time=?, timezone=?, default_venue=?, max_players=?
      WHERE id = 1`,
    [
      next.group_name,
      next.invite_weekday,
      next.invite_time,
      next.remind_weekday,
      next.remind_time,
      next.auto_cancel_enabled,
      next.cutoff_time,
      next.minimum_yes,
      next.default_start_time,
      next.default_end_time,
      next.timezone,
      next.default_venue,
      next.max_players,
    ]
  );
  if (patch.applyTimesToFuture && (patch.default_start_time || patch.default_end_time)) {
    const today = todayISO();
    await getDb().run(
      `UPDATE game_nights SET start_time = ?, end_time = ?, updated_at = ?
       WHERE game_date >= ? AND status = 'scheduled'`,
      [next.default_start_time, next.default_end_time, nowIso(), today]
    );
  }
  if (next.max_players !== cur.max_players) {
    // Raising or removing the cap may free spots (tell the waitlist); lowering it may make the game full.
    const upcoming = await nextPlayerFacingGame();
    if (upcoming && upcoming.status === 'scheduled') await syncGameCapacitySafe(upcoming);
  }
  return await getSettings();
}

function numOr(v, fallback) {
  if (v == null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

async function listPlayers({ includeInactive = true } = {}) {
  if (includeInactive) return await getDb().all('SELECT * FROM players ORDER BY lower(name), id');
  return await getDb().all('SELECT * FROM players WHERE active = 1 ORDER BY lower(name), id');
}

async function getPlayer(id) {
  return await getDb().get('SELECT * FROM players WHERE id = ?', [id]);
}

async function getPlayerByEmail(email) {
  return await getDb().get('SELECT * FROM players WHERE lower(email) = lower(?)', [email]);
}

async function getPlayerByToken(token) {
  if (!token) return null;
  return await getDb().get('SELECT * FROM players WHERE rsvp_token = ?', [token]);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

async function createPlayer({ name, email, phone, active = true }) {
  name = String(name || '').trim();
  email = normalizeEmail(email);
  phone = phone ? String(phone).trim() : null;
  if (!name) throw Object.assign(new Error('Name is required'), { status: 400 });
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error('A valid email is required'), { status: 400 });
  }
  if (await getPlayerByEmail(email)) {
    throw Object.assign(new Error('A player with that email already exists'), { status: 400 });
  }
  const ts = nowIso();
  const token = randomToken(24);
  const result = await getDb().run(
    `INSERT INTO players (name, email, phone, active, rsvp_token, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [name, email, phone, bool01(active), token, ts, ts]
  );
  return await getPlayer(result.lastInsertRowid);
}

async function updatePlayer(id, { name, email, phone, active }) {
  const existing = await getPlayer(id);
  if (!existing) throw Object.assign(new Error('Player not found'), { status: 404 });
  name = name != null ? String(name).trim() : existing.name;
  email = email != null ? normalizeEmail(email) : existing.email;
  phone = phone != null ? (String(phone).trim() || null) : existing.phone;
  const isActive = active == null ? existing.active : bool01(active);
  if (!name) throw Object.assign(new Error('Name is required'), { status: 400 });
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error('A valid email is required'), { status: 400 });
  }
  const clash = await getDb().get('SELECT id FROM players WHERE lower(email) = lower(?) AND id != ?', [email, id]);
  if (clash) throw Object.assign(new Error('A player with that email already exists'), { status: 400 });
  await getDb().run(
    `UPDATE players SET name=?, email=?, phone=?, active=?, updated_at=? WHERE id=?`,
    [name, email, phone, isActive, nowIso(), id]
  );
  return await getPlayer(id);
}

async function deletePlayer(id) {
  const existing = await getPlayer(id);
  if (!existing) throw Object.assign(new Error('Player not found'), { status: 404 });
  await getDb().run('DELETE FROM rsvps WHERE player_id = ?', [id]);
  await getDb().run('DELETE FROM players WHERE id = ?', [id]);
  return existing;
}

async function rotatePlayerToken(id) {
  const token = randomToken(24);
  await getDb().run('UPDATE players SET rsvp_token = ?, updated_at = ? WHERE id = ?', [token, nowIso(), id]);
  return await getPlayer(id);
}

function rsvpUrl(player) {
  return config.baseUrl + '/rsvp/' + player.rsvp_token;
}

function rsvpChoiceUrls(player) {
  const base = rsvpUrl(player);
  return {
    rsvpUrl: base,
    yesUrl: base + '?choice=yes',
    noUrl: base + '?choice=no',
    whosUrl: base + '/whos',
  };
}

function comingLines(tally) {
  return (tally.rows || [])
    .filter((r) => r.status === 'yes')
    .map((r) => (Number(r.coming) > 1 ? r.player.name + ' +' + (Number(r.coming) - 1) : r.player.name));
}

async function gameMailFields(game, settings) {
  const st = settings || await getSettings();
  const location = await resolveLocation(game, st);
  const fields = {
    groupName: st.group_name,
    dateLabel: formatNiceDate(game.game_date),
    startLabel: formatTime12(game.start_time),
    endLabel: formatTime12(game.end_time),
    venue: location.name,
    address: location.address,
    phone: location.phone,
  };
  const theme = themeOf(game);
  if (theme) {
    // Only present when the organizer themed this Monday; plain games get the exact same fields as before.
    fields.themeTitle = theme.title;
    fields.themeNote = theme.note;
    fields.themeWhen = formatEventDay(game.game_date) + ', ' + formatTime12(game.start_time);
  }
  return fields;
}

// ---- Themed Mondays ("Poker & Pizza Night"): still the regular game, just with a title and note ----

const THEME_TITLE_MAX = 80;
const THEME_NOTE_MAX = 500;

/** { title, note } for a themed game row, or null for a plain one. */
function themeOf(game) {
  const title = game && game.theme_title ? String(game.theme_title).trim() : '';
  if (!title) return null;
  return { title, note: game.theme_note ? String(game.theme_note).trim() : '' };
}

/** Save (or, with a blank title, clear) the theme for a Monday. Works weeks ahead: the game row is created if needed. */
async function setGameTheme(iso, { title, note } = {}) {
  const t = String(title == null ? '' : title).trim();
  const n = String(note == null ? '' : note).trim();
  if (!t && n) throw Object.assign(new Error('Add a title for the note, or clear the note.'), { status: 400 });
  if (t.length > THEME_TITLE_MAX) {
    throw Object.assign(new Error('The title is too long (' + THEME_TITLE_MAX + ' characters max).'), { status: 400 });
  }
  if (n.length > THEME_NOTE_MAX) {
    throw Object.assign(new Error('The note is too long (' + THEME_NOTE_MAX + ' characters max).'), { status: 400 });
  }
  const game = await ensureGameNight(iso);
  await getDb().run(
    `UPDATE game_nights SET theme_title = ?, theme_note = ?, updated_at = ? WHERE id = ?`,
    [t || null, t ? (n || null) : null, nowIso(), game.id]
  );
  return await getGame(game.id);
}

/** Optional, organizer-triggered: tell players about a theme that was set after the invite went out. */
async function sendThemeUpdate(iso, now = new Date()) {
  const game = await getGameByDate(iso);
  if (!game || game.status !== 'scheduled') {
    throw Object.assign(new Error('There is no scheduled game on that date.'), { status: 400 });
  }
  if (iso < todayISO(now)) throw Object.assign(new Error('Past dates cannot be edited.'), { status: 400 });
  if (!themeOf(game)) throw Object.assign(new Error('This game has no title to send.'), { status: 400 });
  const players = (await listPlayers({ includeInactive: false })).filter((p) => String(p.email || '').trim());
  const fields = await gameMailFields(game);
  const records = [];
  for (const p of players) {
    const built = mail.themeUpdate({ ...fields, ...rsvpChoiceUrls(p) });
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'theme_update', gameId: game.id, playerId: p.id },
    }));
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('theme_update', { gameId: game.id, game_date: game.game_date, count: players.length, ...delivery });
  return { count: players.length, delivery, records, game };
}

async function claimJobRun(jobType, gameId, result) {
  const res = await getDb().run(
    `INSERT INTO job_runs (job_type, game_night_id, result, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (job_type, game_night_id) DO NOTHING`,
    [jobType, gameId, result || 'claimed', nowIso()]
  );
  return Number(res.changes) > 0;
}

async function jobRunExists(jobType, gameId) {
  const row = await getDb().get(
    'SELECT id FROM job_runs WHERE job_type = ? AND game_night_id = ?',
    [jobType, gameId]
  );
  return !!row;
}

function alreadyOffReason(game, action) {
  const state = game && game.status === 'skipped' ? 'skipped' : 'cancelled';
  return 'Game is already ' + state + '; no ' + action + ' sent';
}

function isOffGame(game) {
  return !!(game && (game.status === 'cancelled' || game.status === 'skipped'));
}

async function getGameByDate(iso) {
  return await getDb().get('SELECT * FROM game_nights WHERE game_date = ?', [iso]);
}

async function getGame(id) {
  return await getDb().get('SELECT * FROM game_nights WHERE id = ?', [id]);
}

function holidaySkipReason(h) {
  return 'Holiday: ' + h.label;
}

/**
 * Ensure the Monday exists as a game_night row.
 * New Mondays that fall on a computed US holiday (or observed date) start as skipped.
 */
async function ensureGameNight(iso, { settings } = {}) {
  if (weekdayUTC(iso) !== 1) {
    throw Object.assign(new Error('Game nights are Mondays only'), { status: 400 });
  }
  const existing = await getGameByDate(iso);
  if (existing) return existing;
  const st = settings || await getSettings();
  const hol = holidayOnDate(iso);
  const ts = nowIso();
  const status = hol ? 'skipped' : 'scheduled';
  const skip_reason = hol ? holidaySkipReason(hol) : null;
  // ON CONFLICT keeps concurrent page loads from colliding on the same Monday.
  await getDb().run(
    `INSERT INTO game_nights (game_date, start_time, end_time, status, skip_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (game_date) DO NOTHING`,
    [iso, st.default_start_time, st.default_end_time, status, skip_reason, ts, ts]
  );
  return await getGameByDate(iso);
}

async function ensureUpcomingGames(weeks = 26, fromIso) {
  const start = upcomingMondayOnOrAfter(fromIso || todayISO());
  const settings = await getSettings();
  const created = [];
  for (let i = 0; i < weeks; i++) {
    created.push(await ensureGameNight(addDaysISO(start, i * 7), { settings }));
  }
  return created;
}

async function skipGame(iso, reason) {
  const game = await ensureGameNight(iso);
  const skip_reason = reason || 'Organizer skipped';
  await getDb().run(
    `UPDATE game_nights SET status = 'skipped', skip_reason = ?, updated_at = ? WHERE id = ?`,
    [skip_reason, nowIso(), game.id]
  );
  return await getGame(game.id);
}

async function restoreGame(iso) {
  const game = await ensureGameNight(iso);
  await getDb().run(
    `UPDATE game_nights SET status = 'scheduled', skip_reason = NULL, updated_at = ? WHERE id = ?`,
    [nowIso(), game.id]
  );
  return await getGame(game.id);
}

async function cancelGame(iso, reason) {
  const game = await ensureGameNight(iso);
  await getDb().run(
    `UPDATE game_nights SET status = 'cancelled', skip_reason = ?, updated_at = ? WHERE id = ?`,
    [reason || 'Cancelled', nowIso(), game.id]
  );
  return await getGame(game.id);
}

async function updateGameTimes(iso, startTime, endTime, opts = {}) {
  const game = await ensureGameNight(iso);
  const nextStart = startTime || game.start_time;
  const nextEnd = endTime || game.end_time;
  let nextHostId = game.host_id == null ? null : Number(game.host_id);
  let nextVenue = game.venue;
  if (opts.hostId !== undefined || opts.venue !== undefined || opts.hostChoice !== undefined) {
    const picked = await parseHostChoice(opts);
    nextHostId = picked.hostId;
    nextVenue = picked.venue;
  }
  await getDb().run(
    `UPDATE game_nights SET start_time = ?, end_time = ?, venue = ?, host_id = ?, updated_at = ? WHERE id = ?`,
    [nextStart, nextEnd, nextVenue, nextHostId, nowIso(), game.id]
  );
  return await getGame(game.id);
}

function emptyLocation() {
  return { name: '', address: '', phone: '', telHref: '', source: '', hostId: null };
}

function telHref(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  let digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = '+' + digits.slice(2);
  const n = digits.replace(/\D/g, '');
  if (n.length < 7) return '';
  if (!digits.startsWith('+') && n.length === 10) digits = '+1' + n;
  else if (!digits.startsWith('+') && n.length === 11 && n.startsWith('1')) digits = '+' + n;
  else if (!digits.startsWith('+')) digits = n;
  return 'tel:' + digits;
}

function locationFromHost(host, source) {
  if (!host || !host.name) return emptyLocation();
  return {
    name: host.name,
    address: host.address || '',
    phone: host.phone || '',
    telHref: telHref(host.phone),
    source: source || 'host',
    hostId: host.id,
  };
}

function locationFrom(game, settings, hosts) {
  hosts = hosts || [];
  if (game && game.host_id) {
    const host = hosts.find((h) => Number(h.id) === Number(game.host_id));
    if (host) return locationFromHost(host, 'host');
  }
  const custom = game && game.venue != null ? String(game.venue).trim() : '';
  if (custom) return { name: custom, address: '', phone: '', telHref: '', source: 'custom', hostId: null };
  const def = hosts.find((h) => h.is_default);
  if (def) return locationFromHost(def, 'default_host');
  const legacy = settings && settings.default_venue != null ? String(settings.default_venue).trim() : '';
  if (legacy) return { name: legacy, address: '', phone: '', telHref: '', source: 'default_venue', hostId: null };
  return emptyLocation();
}

async function resolveLocation(game, settings) {
  const st = settings || await getSettings();
  return locationFrom(game, st, await listHosts());
}

async function effectiveVenue(game, settings) {
  return (await resolveLocation(game, settings)).name;
}

function normalizeHost(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: String(row.name || '').trim(),
    address: row.address != null ? String(row.address).trim() : '',
    phone: row.phone != null ? String(row.phone).trim() : '',
    is_default: Number(row.is_default) === 1,
    created_at: row.created_at,
  };
}

async function listHosts() {
  const rows = await getDb().all('SELECT * FROM hosts ORDER BY is_default DESC, lower(name), id');
  return (rows || []).map(normalizeHost);
}

async function getHost(id) {
  const row = await getDb().get('SELECT * FROM hosts WHERE id = ?', [id]);
  return normalizeHost(row);
}

async function getDefaultHost() {
  const row = await getDb().get('SELECT * FROM hosts WHERE is_default = 1 ORDER BY id LIMIT 1');
  return normalizeHost(row);
}

function hostFields(input) {
  const name = String(input && input.name != null ? input.name : '').trim();
  if (!name) throw Object.assign(new Error('Host name is required.'), { status: 400 });
  return {
    name,
    address: String(input && input.address != null ? input.address : '').trim(),
    phone: String(input && input.phone != null ? input.phone : '').trim(),
    is_default: bool01(input && input.is_default),
  };
}

async function clearOtherDefaults(keepId) {
  if (keepId) await getDb().run('UPDATE hosts SET is_default = 0 WHERE id != ?', [keepId]);
  else await getDb().run('UPDATE hosts SET is_default = 0');
}

async function createHost(input) {
  const fields = hostFields(input);
  if (fields.is_default) await clearOtherDefaults();
  const res = await getDb().run(
    `INSERT INTO hosts (name, address, phone, is_default, created_at) VALUES (?, ?, ?, ?, ?)`,
    [fields.name, fields.address, fields.phone, fields.is_default, nowIso()]
  );
  return await getHost(res.lastInsertRowid);
}

async function updateHost(id, input) {
  const current = await getHost(id);
  if (!current) throw Object.assign(new Error('Host not found.'), { status: 404 });
  const fields = hostFields({
    name: input.name != null ? input.name : current.name,
    address: input.address != null ? input.address : current.address,
    phone: input.phone != null ? input.phone : current.phone,
    is_default: input.is_default != null ? input.is_default : current.is_default,
  });
  if (fields.is_default) await clearOtherDefaults(id);
  await getDb().run(
    `UPDATE hosts SET name = ?, address = ?, phone = ?, is_default = ? WHERE id = ?`,
    [fields.name, fields.address, fields.phone, fields.is_default, id]
  );
  return await getHost(id);
}

async function setDefaultHost(id) {
  const current = await getHost(id);
  if (!current) throw Object.assign(new Error('Host not found.'), { status: 404 });
  await clearOtherDefaults(id);
  await getDb().run('UPDATE hosts SET is_default = 1 WHERE id = ?', [id]);
  return await getHost(id);
}

async function deleteHost(id) {
  const current = await getHost(id);
  if (!current) throw Object.assign(new Error('Host not found.'), { status: 404 });
  await getDb().run('UPDATE game_nights SET host_id = NULL WHERE host_id = ?', [id]);
  await getDb().run('DELETE FROM hosts WHERE id = ?', [id]);
  return current;
}

async function parseHostChoice(opts = {}) {
  const choice = opts.hostChoice != null ? String(opts.hostChoice) : (opts.hostId != null ? String(opts.hostId) : undefined);
  if (choice === undefined && opts.venue !== undefined && opts.hostId === undefined) {
    return { hostId: null, venue: String(opts.venue || '').trim() || null };
  }
  const raw = choice == null ? '' : String(choice).trim();
  if (raw === 'custom') {
    return { hostId: null, venue: String(opts.venue || '').trim() || null };
  }
  if (raw === '' || raw === 'default') {
    return { hostId: null, venue: null };
  }
  const id = Number(raw);
  if (!Number.isFinite(id) || id <= 0) {
    throw Object.assign(new Error('Choose a saved host or Custom.'), { status: 400 });
  }
  const host = await getHost(id);
  if (!host) throw Object.assign(new Error('That host was not found.'), { status: 400 });
  return { hostId: host.id, venue: null };
}

function hostSelectState(game, hosts) {
  hosts = hosts || [];
  if (game && game.host_id) {
    const host = hosts.find((h) => Number(h.id) === Number(game.host_id));
    if (host) return { selected: String(host.id), customVenue: '' };
  }
  const custom = game && game.venue != null ? String(game.venue).trim() : '';
  if (custom) return { selected: 'custom', customVenue: custom };
  const def = hosts.find((h) => h.is_default);
  if (def) return { selected: String(def.id), customVenue: '' };
  return { selected: '', customVenue: '' };
}

async function nextScheduledGame(fromIso) {
  await ensureUpcomingGames(16, fromIso);
  const start = fromIso || todayISO();
  return await getDb().get(
    `SELECT * FROM game_nights
     WHERE game_date >= ? AND status = 'scheduled'
     ORDER BY game_date ASC LIMIT 1`,
    [start]
  );
}

/** Next night players and the dashboard should see: scheduled or cancelled (skipped holidays are jumped). */
async function nextPlayerFacingGame(fromIso) {
  await ensureUpcomingGames(16, fromIso);
  const start = fromIso || todayISO();
  return await getDb().get(
    `SELECT * FROM game_nights
     WHERE game_date >= ? AND status IN ('scheduled', 'cancelled')
     ORDER BY game_date ASC LIMIT 1`,
    [start]
  );
}

async function notifyPlayersOfCancellation(game, { reason, cancelledBy } = {}) {
  const players = await listPlayers({ includeInactive: false });
  const st = await getSettings();
  const built = mail.cancel({
    ...(await gameMailFields(game, st)),
    reason: reason || '',
    cancelledBy: cancelledBy || '',
  });
  const records = [];
  for (const p of players) {
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'cancel', gameId: game.id, playerId: p.id },
    }));
    if (p.phone) {
      await notify.sendSms({ to: p.phone, text: built.text, meta: { kind: 'cancel', playerId: p.id } });
    }
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('cancel_game', {
    gameId: game.id,
    game_date: game.game_date,
    reason: reason || null,
    cancelledBy: cancelledBy || null,
    count: players.length,
    ...delivery,
  });
  return { count: players.length, delivery, records };
}

async function notifyPlayersOfReinstate(game) {
  const players = await listPlayers({ includeInactive: false });
  const st = await getSettings();
  const fields = await gameMailFields(game, st);
  const records = [];
  for (const p of players) {
    const built = mail.reinstate({ ...fields, ...rsvpChoiceUrls(p) });
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'reinstate', gameId: game.id, playerId: p.id },
    }));
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('reinstate_game', {
    gameId: game.id,
    game_date: game.game_date,
    count: players.length,
    ...delivery,
  });
  return { count: players.length, delivery, records };
}

async function reinstateUpcomingGame(iso) {
  const game = await getGameByDate(iso) || await ensureGameNight(iso);
  if (game.status !== 'cancelled') {
    throw Object.assign(new Error('This game is not cancelled.'), { status: 400 });
  }
  const restored = await restoreGame(iso);
  const notified = await notifyPlayersOfReinstate(restored);
  restored.delivery = notified.delivery;
  return restored;
}

async function cancelUpcomingGame(iso, { reason, cancelledBy } = {}) {
  const game = await getGameByDate(iso) || await ensureGameNight(iso);
  if (game.status === 'cancelled') {
    throw Object.assign(new Error('This game is already cancelled.'), { status: 400 });
  }
  const skipReason = (reason && String(reason).trim()) || (cancelledBy ? 'Cancelled by ' + cancelledBy : 'Organizer cancelled');
  const cancelled = await cancelGame(iso, skipReason);
  const notified = await notifyPlayersOfCancellation(cancelled, { reason: String(reason || '').trim(), cancelledBy });
  cancelled.delivery = notified.delivery;
  return cancelled;
}

async function gamesInMonth(year, month) {
  const start = year + '-' + String(month).padStart(2, '0') + '-01';
  const endDay = daysInMonth(year, month);
  const end = year + '-' + String(month).padStart(2, '0') + '-' + String(endDay).padStart(2, '0');
  // Materialize each Monday in the visible range (including days that pad from adjacent months later).
  const firstMonday = upcomingMondayOnOrAfter(addDaysISO(start, -6));
  let iso = firstMonday;
  while (iso <= addDaysISO(end, 6)) {
    if (weekdayUTC(iso) === 1) await ensureGameNight(iso);
    iso = addDaysISO(iso, 7);
  }
  return await getDb().all(
    `SELECT * FROM game_nights WHERE game_date >= ? AND game_date <= ? ORDER BY game_date`,
    [addDaysISO(start, -7), addDaysISO(end, 7)]
  );
}

async function upcomingList(limit = 8) {
  await ensureUpcomingGames(20);
  return await getDb().all(
    `SELECT * FROM game_nights WHERE game_date >= ? ORDER BY game_date ASC LIMIT ?`,
    [upcomingMondayOnOrAfter(todayISO()), limit]
  );
}

function partyFor(rsvp) {
  if (!rsvp || rsvp.status !== 'yes') return 0;
  const n = Number(rsvp.party_size) || 1;
  return Math.max(1, n);
}

async function tallyForGame(game, players) {
  const rsvps = game
    ? await getDb().all('SELECT * FROM rsvps WHERE game_night_id = ?', [game.id])
    : [];
  const byPlayer = new Map(rsvps.map((r) => [Number(r.player_id), r]));
  const list = players || await listPlayers({ includeInactive: false });
  let yesPeople = 0;
  let yesPlayers = 0;
  let no = 0;
  let unanswered = 0;
  const rows = list.map((p) => {
    const r = byPlayer.get(Number(p.id));
    if (!r || !r.status) {
      unanswered++;
      return { player: p, rsvp: null, status: 'unanswered', coming: 0, setByName: null };
    }
    if (r.status === 'yes') {
      yesPlayers++;
      yesPeople += partyFor(r);
    } else if (r.status === 'no') no++;
    else {
      // Old "Maybe" rows (that option was removed) count as no response.
      unanswered++;
      return { player: p, rsvp: r, status: 'unanswered', coming: 0, setByName: r.set_by_name || null };
    }
    return { player: p, rsvp: r, status: r.status, coming: partyFor(r), setByName: r.set_by_name || null };
  });
  const settings = await getSettings();
  const minimum = settings.minimum_yes;
  const maxPlayers = Number(settings.max_players) || 0;
  return {
    yesPeople,
    yesPlayers,
    no,
    unanswered,
    maxPlayers,
    hasCap: maxPlayers > 0,
    full: maxPlayers > 0 && yesPeople >= maxPlayers,
    over: maxPlayers > 0 && yesPeople > maxPlayers,
    spotsLeft: maxPlayers > 0 ? Math.max(0, maxPlayers - yesPeople) : null,
    meetsMinimum: yesPeople >= minimum,
    minimum,
    rows,
  };
}

async function getRsvp(playerId, gameId) {
  return legacyRsvp(await getRsvpRow(playerId, gameId));
}

async function getRsvpRow(playerId, gameId) {
  return await getDb().get('SELECT * FROM rsvps WHERE player_id = ? AND game_night_id = ?', [playerId, gameId]);
}

/** Old "Maybe" answers (the option was removed) read as no response. The row itself is left alone. */
function legacyRsvp(row) {
  if (row && row.status !== 'yes' && row.status !== 'no') return { ...row, status: '' };
  return row;
}

// ---- Player cap, "game is full" email and waitlist (Monday game only) ----

const MAX_PLAYERS_LIMIT = 99;

/** Blank / 0 = no limit. undefined = leave the setting as it is. */
function parseMaxPlayers(v, fallback) {
  if (v === undefined) return fallback;
  if (v === null || (typeof v === 'string' && !v.trim())) return 0;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > MAX_PLAYERS_LIMIT) {
    throw Object.assign(new Error('Max players must be a whole number from 1 to ' + MAX_PLAYERS_LIMIT + ', or blank for no limit.'), { status: 400 });
  }
  return n;
}

// One RSVP save at a time, so the cap check and the write below can't be interleaved by two
// people tapping Yes in the same instant (this app runs as a single process).
let rsvpLock = Promise.resolve();
function withRsvpLock(fn) {
  const run = rsvpLock.then(fn);
  rsvpLock = run.then(() => undefined, () => undefined);
  return run;
}

/** People coming (Yes players plus their guests), the same count auto-cancel uses: active players only. */
async function headcountForGame(gameId, { excludePlayerId } = {}) {
  const params = [gameId];
  let extra = '';
  if (excludePlayerId != null) {
    extra = ' AND r.player_id != ?';
    params.push(Number(excludePlayerId));
  }
  const row = await getDb().get(
    `SELECT COALESCE(SUM(CASE WHEN r.party_size < 1 THEN 1 ELSE r.party_size END), 0) AS n
     FROM rsvps r JOIN players p ON p.id = r.player_id
     WHERE r.game_night_id = ? AND r.status = 'yes' AND p.active = 1` + extra,
    params
  );
  return Number(row && row.n ? row.n : 0);
}

async function capacityFor(game, settings) {
  const st = settings || await getSettings();
  const cap = Number(st.max_players) || 0;
  const headcount = game ? await headcountForGame(game.id) : 0;
  const hasCap = cap > 0;
  return {
    cap,
    hasCap,
    headcount,
    full: hasCap && headcount >= cap,
    over: hasCap && headcount > cap,
    spotsLeft: hasCap ? Math.max(0, cap - headcount) : null,
  };
}

function gameFullError({ cap, available, party }) {
  const err = new Error("This week's game is full");
  err.status = 409;
  err.code = 'game_full';
  err.cap = cap;
  err.available = Math.max(0, available);
  err.detail = err.available > 0
    ? 'There is room for ' + err.available + ' in your party, but you asked for ' + party + '.'
    : '';
  return err;
}

async function writeRsvp({ playerId, game, status, party_size, message, message_visibility, setBy, allowOverCap }) {
  const db = getDb();
  const existing = await getRsvpRow(playerId, game.id);
  let party = party_size != null ? Math.max(1, Number(party_size) || 1) : (existing && Number(existing.party_size)) || 1;
  if (status !== 'yes') party = 1;
  if (party > 12) party = 12;
  const prevYes = existing && existing.status === 'yes' ? partyFor(existing) : 0;

  // Existing Yeses are never kicked out when the cap drops; only a new Yes, or more guests, is blocked.
  let capLimit = 0;
  if (status === 'yes' && !allowOverCap && party > prevYes) {
    const cap = Number((await getSettings()).max_players) || 0;
    if (cap > 0) {
      const others = await headcountForGame(game.id, { excludePlayerId: playerId });
      if (others + party > cap) throw gameFullError({ cap, available: cap - others, party });
      capLimit = cap;
    }
  }

  const vis = message_visibility === 'group'
    ? 'group'
    : message_visibility === 'organizer'
      ? 'organizer'
      : (existing && existing.message_visibility) || 'organizer';
  const msg = message != null ? String(message).trim() : (existing && existing.message) || '';
  let setByName;
  let setByKind;
  if (setBy && setBy.name) {
    setByName = String(setBy.name).trim();
    setByKind = setBy.kind || 'organizer';
  } else if (existing) {
    setByName = existing.set_by_name || null;
    setByKind = existing.set_by_kind || null;
  } else {
    setByName = null;
    setByKind = null;
  }
  const ts = nowIso();
  if (existing) {
    await db.run(
      `UPDATE rsvps SET status=?, party_size=?, message=?, message_visibility=?, set_by_name=?, set_by_kind=?, updated_at=? WHERE id=?`,
      [status, party, msg, vis, setByName, setByKind, ts, existing.id]
    );
  } else {
    await db.run(
      `INSERT INTO rsvps (player_id, game_night_id, status, party_size, message, message_visibility, set_by_name, set_by_kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [playerId, game.id, status, party, msg, vis, setByName, setByKind, ts, ts]
    );
  }

  // Belt and braces: if anything else slipped a Yes in between, undo this one rather than overfill.
  if (capLimit > 0 && (await headcountForGame(game.id)) > capLimit) {
    if (existing) {
      await db.run(
        `UPDATE rsvps SET status=?, party_size=?, message=?, message_visibility=?, set_by_name=?, set_by_kind=?, updated_at=? WHERE id=?`,
        [existing.status, existing.party_size, existing.message, existing.message_visibility, existing.set_by_name, existing.set_by_kind, existing.updated_at, existing.id]
      );
    } else {
      await db.run('DELETE FROM rsvps WHERE player_id = ? AND game_night_id = ?', [playerId, game.id]);
    }
    throw gameFullError({ cap: capLimit, available: 0, party });
  }

  // Answering No, or getting the Yes (or the extra guests) they wanted, takes them off the waitlist.
  if (status === 'no' || (status === 'yes' && party > prevYes)) {
    await db.run('DELETE FROM game_waitlist WHERE game_night_id = ? AND player_id = ?', [game.id, playerId]);
  }
  return { existing: legacyRsvp(existing), saved: await getRsvp(playerId, game.id) };
}

async function saveRsvp(playerId, gameId, { status, party_size, message, message_visibility, setBy, notify: shouldNotify = true, allowOverCap = false } = {}) {
  const allowed = { yes: 1, no: 1 };
  if (!allowed[status]) throw Object.assign(new Error('Choose Yes or No'), { status: 400 });
  const game = await getGame(gameId);
  if (!game) throw Object.assign(new Error('Game not found'), { status: 404 });
  if (game.status !== 'scheduled') {
    throw Object.assign(new Error('This night is not scheduled'), { status: 400 });
  }
  const player = await getPlayer(playerId);
  if (!player) throw Object.assign(new Error('Player not found'), { status: 404 });
  const { existing, saved } = await withRsvpLock(() =>
    writeRsvp({ playerId, game, status, party_size, message, message_visibility, setBy, allowOverCap })
  );
  if (shouldNotify) await notifyForRsvpMessage({ player, game, previous: existing, saved });
  await syncGameCapacitySafe(game);
  return saved;
}

/**
 * Called after anything that can change the headcount or the cap.
 * Full: email the players who haven't answered, once per game. Room again: tell the waitlist.
 */
async function syncGameCapacity(game) {
  const fresh = game ? await getGame(game.id) : null;
  if (!fresh || fresh.status !== 'scheduled') return { action: 'none' };
  const cap = await capacityFor(fresh);
  if (cap.full) {
    await getDb().run('UPDATE game_waitlist SET notified_at = NULL WHERE game_night_id = ? AND notified_at IS NOT NULL', [fresh.id]);
    return { action: 'full', ...(await sendGameFullEmails(fresh)) };
  }
  const spot = await notifyWaitlistSpotOpened(fresh);
  return { action: spot.count ? 'spot_open' : 'none', ...spot };
}

async function syncGameCapacitySafe(game) {
  try {
    return await syncGameCapacity(game);
  } catch (err) {
    console.error('[capacity] sync failed:', err && err.message ? err.message : err);
    return null;
  }
}

async function waitlistPlayerIds(gameId) {
  const rows = await getDb().all('SELECT player_id FROM game_waitlist WHERE game_night_id = ?', [gameId]);
  return new Set((rows || []).map((r) => Number(r.player_id)));
}

async function gameFullNoticeIds(gameId) {
  const rows = await getDb().all('SELECT player_id FROM game_full_notices WHERE game_night_id = ?', [gameId]);
  return new Set((rows || []).map((r) => Number(r.player_id)));
}

/** "This week's game is full" to active players who haven't answered. Sent once per game, ever. */
async function sendGameFullEmails(game) {
  const claimed = await claimJobRun('game_full', game.id, 'sent');
  if (!claimed) return { skipped: true, count: 0 };
  const st = await getSettings();
  const t = await tallyForGame(game);
  const waitlisted = await waitlistPlayerIds(game.id);
  const to = t.rows
    .filter((r) => r.status === 'unanswered' && !waitlisted.has(Number(r.player.id)) && String(r.player.email || '').trim())
    .map((r) => r.player);
  const fields = await gameMailFields(game, st);
  const records = [];
  for (const p of to) {
    const built = mail.gameFull({ ...fields, ...rsvpChoiceUrls(p), maxPlayers: Number(st.max_players) || 0 });
    const record = await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'game_full', gameId: game.id, playerId: p.id },
    });
    records.push(record);
    if (record && (record.delivered || record.stub)) {
      await getDb().run(
        `INSERT INTO game_full_notices (game_night_id, player_id, sent_at) VALUES (?, ?, ?)
         ON CONFLICT (game_night_id, player_id) DO NOTHING`,
        [game.id, p.id, nowIso()]
      );
    }
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('game_full', { gameId: game.id, game_date: game.game_date, count: to.length, ...delivery });
  return { skipped: false, count: to.length, recipients: to.map((p) => p.email), delivery };
}

/** The waitlist for a game, in the order people joined. */
async function listWaitlist(gameId) {
  const rows = await getDb().all(
    `SELECT w.id, w.player_id, w.created_at, w.notified_at, p.name, p.email, p.rsvp_token
     FROM game_waitlist w JOIN players p ON p.id = w.player_id
     WHERE w.game_night_id = ? AND p.active = 1
     ORDER BY w.created_at ASC, w.id ASC`,
    [gameId]
  );
  return (rows || []).map((r, i) => ({ ...r, position: i + 1 }));
}

async function waitlistPosition(gameId, playerId) {
  const hit = (await listWaitlist(gameId)).find((e) => Number(e.player_id) === Number(playerId));
  return hit ? hit.position : null;
}

async function joinWaitlist(playerId, gameId) {
  const game = await getGame(gameId);
  if (!game) throw Object.assign(new Error('Game not found'), { status: 404 });
  if (game.status !== 'scheduled') throw Object.assign(new Error('This night is not scheduled'), { status: 400 });
  const player = await getPlayer(playerId);
  if (!player || !Number(player.active)) throw Object.assign(new Error('Player not found'), { status: 404 });
  const cap = await capacityFor(game);
  if (!cap.hasCap) {
    throw Object.assign(new Error('There is no player limit right now, so there is no waitlist. Just tap Yes.'), { status: 400 });
  }
  const mine = await getRsvp(playerId, gameId);
  if (!cap.full && !(mine && mine.status === 'yes')) {
    throw Object.assign(new Error('There is room again. Tap Yes to grab your spot.'), { status: 400 });
  }
  const res = await getDb().run(
    `INSERT INTO game_waitlist (game_night_id, player_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT (game_night_id, player_id) DO NOTHING`,
    [gameId, playerId, nowIso()]
  );
  return { added: Number(res.changes) > 0, position: await waitlistPosition(gameId, playerId) };
}

async function leaveWaitlist(playerId, gameId) {
  const res = await getDb().run('DELETE FROM game_waitlist WHERE game_night_id = ? AND player_id = ?', [gameId, playerId]);
  return { removed: Number(res.changes) > 0 };
}

/** "A spot opened — first to click gets it" to everyone on the waitlist who hasn't been told since the game last filled up. */
async function notifyWaitlistSpotOpened(game) {
  const waiting = (await listWaitlist(game.id)).filter((e) => !e.notified_at && String(e.email || '').trim());
  if (!waiting.length) return { count: 0 };
  const st = await getSettings();
  const fields = await gameMailFields(game, st);
  const records = [];
  for (const e of waiting) {
    const claimed = await getDb().run(
      'UPDATE game_waitlist SET notified_at = ? WHERE id = ? AND notified_at IS NULL',
      [nowIso(), e.id]
    );
    if (!Number(claimed.changes)) continue;
    const built = mail.spotOpened({ ...fields, ...rsvpChoiceUrls({ rsvp_token: e.rsvp_token }) });
    const record = await notify.sendEmail({
      to: e.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'waitlist_spot_open', gameId: game.id, playerId: e.player_id },
    });
    records.push(record);
    if (!(record && (record.delivered || record.stub))) {
      await getDb().run('UPDATE game_waitlist SET notified_at = NULL WHERE id = ?', [e.id]);
    }
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('waitlist_spot_open', { gameId: game.id, game_date: game.game_date, count: records.length, ...delivery });
  return { count: records.length, delivery };
}

function publicMessageLines(tally) {
  return (tally.rows || [])
    .filter((r) => r.rsvp && r.rsvp.message && r.rsvp.message_visibility === 'group')
    .map((r) => r.player.name + ': ' + r.rsvp.message);
}

function publicMessagesBlock(tally) {
  const lines = publicMessageLines(tally);
  if (!lines.length) return '';
  return '\nGroup messages:\n' + lines.join('\n') + '\n';
}

async function organizerNotifyEmails() {
  const rows = await getDb().all(
    `SELECT email FROM admin_users WHERE email IS NOT NULL AND (role = 'owner' OR role IS NULL OR role = '')`
  );
  const seen = new Set();
  const emails = [];
  for (const r of rows || []) {
    const email = String(r.email || '').trim();
    const key = email.toLowerCase();
    if (!email || seen.has(key)) continue;
    seen.add(key);
    emails.push(email);
  }
  return emails;
}

const MESSAGE_NOTIFY_QUIET_MS = 2 * 60 * 1000;

function rsvpMessageVisibility(row) {
  return row && row.message_visibility === 'group' ? 'group' : 'organizer';
}

function rsvpMessageText(row) {
  return row && row.message ? String(row.message).trim() : '';
}

async function setMessageNotifyPending(rsvpId, pendingAt) {
  await getDb().run(
    `UPDATE rsvps SET message_notify_pending_at = ? WHERE id = ?`,
    [pendingAt, rsvpId]
  );
}

async function notifyForRsvpMessage({ previous, saved }) {
  if (!saved) return;
  const msg = rsvpMessageText(saved);
  const vis = rsvpMessageVisibility(saved);
  const changed = !previous
    || rsvpMessageText(previous) !== msg
    || rsvpMessageVisibility(previous) !== vis;
  if (!changed) return;
  if (!msg || vis !== 'organizer') {
    await setMessageNotifyPending(saved.id, null);
    return;
  }
  await setMessageNotifyPending(saved.id, nowIso());
}

async function sendOrganizerPrivateMessage({ player, game, message }) {
  const msg = String(message || '').trim();
  if (!msg) return;
  const st = await getSettings();
  const emails = await organizerNotifyEmails();
  const playerEmail = String((player && player.email) || '').trim();
  const replyTo = notify.looksLikeEmail(playerEmail) ? playerEmail : undefined;
  const built = mail.privateMessage({
    groupName: st.group_name,
    playerName: player.name,
    dateLabel: formatNiceDate(game.game_date),
    message: msg,
    canReply: !!replyTo,
  });
  for (const to of emails) {
    await notify.sendEmail({
      to,
      subject: built.subject,
      text: built.text,
      html: built.html,
      replyTo,
      meta: { kind: 'private_message', gameId: game.id, playerId: player.id, visibility: 'organizer' },
    });
  }
  await notify.log('organizer_message', {
    gameId: game.id,
    game_date: game.game_date,
    playerId: player.id,
    player: player.name,
    message: msg,
    visibility: 'organizer',
    recipients: emails,
  });
}

async function runPendingMessageNotifyJob(now = new Date()) {
  const cutoff = new Date(now.getTime() - MESSAGE_NOTIFY_QUIET_MS).toISOString();
  const due = await getDb().all(
    `SELECT * FROM rsvps
     WHERE message_notify_pending_at IS NOT NULL
       AND message_notify_pending_at <= ?
     ORDER BY message_notify_pending_at ASC, id ASC`,
    [cutoff]
  );
  const sent = [];
  const failed = [];
  for (const row of due || []) {
    const claimed = await getDb().run(
      `UPDATE rsvps
       SET message_notify_pending_at = NULL
       WHERE id = ? AND message_notify_pending_at = ?`,
      [row.id, row.message_notify_pending_at]
    );
    if (!Number(claimed.changes)) continue;
    try {
      const current = await getDb().get('SELECT * FROM rsvps WHERE id = ?', [row.id]);
      const msg = rsvpMessageText(current);
      const vis = rsvpMessageVisibility(current);
      if (!current || !msg || vis !== 'organizer') continue;
      const player = await getPlayer(current.player_id);
      const game = await getGame(current.game_night_id);
      if (!player || !game) continue;
      await sendOrganizerPrivateMessage({ player, game, message: msg });
      sent.push({ rsvpId: current.id, playerId: player.id, gameId: game.id });
    } catch (err) {
      await getDb().run(
        `UPDATE rsvps
         SET message_notify_pending_at = ?
         WHERE id = ? AND message_notify_pending_at IS NULL`,
        [row.message_notify_pending_at, row.id]
      );
      failed.push({ rsvpId: row.id, error: err && err.message ? err.message : String(err) });
    }
  }
  return { ok: true, sent: sent.length, failed: failed.length, results: sent, errors: failed };
}

async function publicWhosPlaying(game) {
  const t = await tallyForGame(game);
  const publicRows = t.rows.map((row) => {
    const msg =
      row.rsvp && row.rsvp.message && row.rsvp.message_visibility === 'group' ? row.rsvp.message : '';
    return {
      name: row.player.name,
      status: row.status,
      coming: row.status === 'yes' ? row.coming : null,
      publicMessage: msg,
    };
  });
  return { tally: t, rows: publicRows, game };
}

function normalizePlayerIds(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (raw == null || raw === '' ? [] : String(raw).split(/[\s,]+/));
  const ids = [];
  const seen = new Set();
  for (const item of list) {
    const n = Number(item);
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    ids.push(n);
  }
  return ids;
}

function isSelectedAudience(audience) {
  return audience === 'selected' || audience === 'custom';
}

async function recipientsForAnnouncement(game, audience, playerIds) {
  const players = await listPlayers({ includeInactive: false });
  if (isSelectedAudience(audience)) {
    const wanted = new Set(normalizePlayerIds(playerIds));
    return players.filter((p) => wanted.has(p.id));
  }
  if (audience === 'all' || !game) return players;
  const t = await tallyForGame(game, players);
  if (audience === 'yes') return t.rows.filter((r) => r.status === 'yes').map((r) => r.player);
  if (audience === 'no') return t.rows.filter((r) => r.status === 'no').map((r) => r.player);
  return players;
}

async function previewAnnouncement({ gameId, audience, subject, body, playerIds } = {}) {
  const game = gameId ? await getGame(gameId) : await nextScheduledGame();
  const aud = audience || 'all';
  const ids = normalizePlayerIds(playerIds);
  const recipients = await recipientsForAnnouncement(game, aud, ids);
  return { game, audience: aud, subject, body, recipients, count: recipients.length, playerIds: ids };
}

async function sendAnnouncement({ gameId, audience, subject, body, playerIds } = {}) {
  const preview = await previewAnnouncement({ gameId, audience, subject, body, playerIds });
  if (isSelectedAudience(preview.audience) && !preview.recipients.length) {
    throw Object.assign(new Error('Select at least one player.'), { status: 400 });
  }
  const ts = nowIso();
  const st = await getSettings();
  const fields = preview.game ? await gameMailFields(preview.game, st) : { groupName: st.group_name };
  const built = mail.announcement({ ...fields, subject: subject || '', body: body || '' });
  const result = await getDb().run(
    `INSERT INTO announcements (game_night_id, audience, subject, body, recipient_count, status, created_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [preview.game ? preview.game.id : null, preview.audience, built.subject, body || '', preview.count, 'sent', ts, ts]
  );
  const records = [];
  for (const p of preview.recipients) {
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'announcement', playerId: p.id, audience: preview.audience },
    }));
  }
  const delivery = notify.deliveryCounts(records);
  return { ...preview, id: result.lastInsertRowid, status: 'sent', delivery };
}

async function sendTestAnnouncement({ to, gameId, subject, body } = {}) {
  const email = String(to || '').trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error('A valid email is required.'), { status: 400 });
  }
  const game = gameId ? await getGame(gameId) : await nextScheduledGame();
  const st = await getSettings();
  const fields = game ? await gameMailFields(game, st) : { groupName: st.group_name };
  const built = mail.announcement({ ...fields, subject: subject || '', body: body || '' });
  const record = await notify.sendEmail({
    to: email,
    subject: built.subject,
    text: built.text,
    html: built.html,
    meta: { kind: 'announcement_test' },
  });
  return {
    to: email,
    subject: built.subject,
    body: body || '',
    delivery: notify.deliveryCounts([record]),
    record,
  };
}

async function listAnnouncements(limit = 20) {
  return await getDb().all('SELECT * FROM announcements ORDER BY id DESC LIMIT ?', [limit]);
}

function parseStoredPlayerIds(raw) {
  if (raw == null || raw === '') return [];
  if (Array.isArray(raw)) return normalizePlayerIds(raw);
  try {
    return normalizePlayerIds(JSON.parse(raw));
  } catch {
    return normalizePlayerIds(raw);
  }
}

function audienceLabel(audience) {
  if (audience === 'selected' || audience === 'custom') return 'Specific players';
  if (audience === 'all') return 'Everyone';
  if (audience === 'yes') return 'Coming';
  if (audience === 'no') return 'Not coming';
  return audience || '';
}

async function scheduleAnnouncement({ audience, subject, body, playerIds, sendAtLocal, createdBy, now } = {}) {
  const parsed = parsePhoenixLocalDateTime(sendAtLocal);
  if (!parsed) {
    throw Object.assign(new Error('Enter a valid date and time.'), { status: 400 });
  }
  const current = now instanceof Date ? now : new Date();
  if (parsed.at.getTime() <= current.getTime()) {
    throw Object.assign(new Error('Choose a future date and time.'), { status: 400 });
  }
  const preview = await previewAnnouncement({ audience, subject, body, playerIds });
  if (isSelectedAudience(preview.audience) && !preview.recipients.length) {
    throw Object.assign(new Error('Select at least one player.'), { status: 400 });
  }
  const ids = isSelectedAudience(preview.audience) ? preview.playerIds : [];
  const ts = nowIso();
  const result = await getDb().run(
    `INSERT INTO scheduled_announcements
      (audience, player_ids_json, subject, body, send_at, send_at_local, status, created_by, sent_at, recipient_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?)`,
    [
      preview.audience,
      ids.length ? JSON.stringify(ids) : null,
      String(subject || ''),
      String(body || ''),
      parsed.at.toISOString(),
      parsed.local,
      createdBy ? String(createdBy) : null,
      ts,
    ]
  );
  return {
    id: result.lastInsertRowid,
    audience: preview.audience,
    playerIds: ids,
    subject: String(subject || ''),
    body: String(body || ''),
    send_at: parsed.at.toISOString(),
    send_at_local: parsed.local,
    sendAtLabel: formatPhoenixDateTimeLabel(parsed.local),
    status: 'pending',
    created_by: createdBy ? String(createdBy) : null,
    count: preview.count,
  };
}

async function decorateScheduledAnnouncement(row) {
  if (!row) return row;
  const playerIds = parseStoredPlayerIds(row.player_ids_json);
  const preview = await previewAnnouncement({
    audience: row.audience,
    subject: row.subject,
    body: row.body,
    playerIds,
  });
  const count = row.status === 'sent' && row.recipient_count != null ? Number(row.recipient_count) : preview.count;
  return {
    ...row,
    playerIds,
    count,
    audienceLabel: audienceLabel(row.audience),
    sendAtLabel: formatPhoenixDateTimeLabel(row.send_at_local),
  };
}

async function listScheduledAnnouncements({ status = 'pending' } = {}) {
  const rows = status
    ? await getDb().all(
        'SELECT * FROM scheduled_announcements WHERE status = ? ORDER BY send_at ASC, id ASC',
        [status]
      )
    : await getDb().all('SELECT * FROM scheduled_announcements ORDER BY send_at ASC, id ASC');
  const out = [];
  for (const row of rows || []) out.push(await decorateScheduledAnnouncement(row));
  return out;
}

async function getScheduledAnnouncement(id) {
  const row = await getDb().get('SELECT * FROM scheduled_announcements WHERE id = ?', [id]);
  return row ? await decorateScheduledAnnouncement(row) : undefined;
}

async function cancelScheduledAnnouncement(id) {
  const row = await getDb().get('SELECT * FROM scheduled_announcements WHERE id = ?', [id]);
  if (!row) throw Object.assign(new Error('That scheduled announcement was not found.'), { status: 404 });
  if (row.status !== 'pending') {
    throw Object.assign(new Error('Only a pending announcement can be cancelled.'), { status: 400 });
  }
  const res = await getDb().run(
    `UPDATE scheduled_announcements SET status = 'cancelled' WHERE id = ? AND status = 'pending'`,
    [id]
  );
  if (!Number(res.changes)) {
    throw Object.assign(new Error('Only a pending announcement can be cancelled.'), { status: 400 });
  }
  return await decorateScheduledAnnouncement({ ...row, status: 'cancelled' });
}

async function runScheduledAnnouncementsJob(now = new Date()) {
  const due = await getDb().all(
    `SELECT * FROM scheduled_announcements
     WHERE status = 'pending' AND send_at <= ?
     ORDER BY send_at ASC, id ASC`,
    [now.toISOString()]
  );
  const sent = [];
  const failed = [];
  for (const row of due || []) {
    const claimed = await getDb().run(
      `UPDATE scheduled_announcements SET status = 'sending' WHERE id = ? AND status = 'pending'`,
      [row.id]
    );
    if (!Number(claimed.changes)) continue;
    try {
      const result = await sendAnnouncement({
        audience: row.audience,
        subject: row.subject,
        body: row.body,
        playerIds: parseStoredPlayerIds(row.player_ids_json),
      });
      const ts = nowIso();
      await getDb().run(
        `UPDATE scheduled_announcements SET status = 'sent', sent_at = ?, recipient_count = ? WHERE id = ?`,
        [ts, result.count, row.id]
      );
      await notify.log('scheduled_announcement', {
        scheduledId: row.id,
        audience: row.audience,
        subject: row.subject,
        send_at: row.send_at,
        recipient_count: result.count,
        ...result.delivery,
      });
      sent.push({ id: row.id, count: result.count, delivery: result.delivery });
    } catch (err) {
      await getDb().run(
        `UPDATE scheduled_announcements SET status = 'pending' WHERE id = ? AND status = 'sending'`,
        [row.id]
      );
      failed.push({ id: row.id, error: err && err.message ? err.message : String(err) });
    }
  }
  return { ok: true, sent: sent.length, failed: failed.length, results: sent, errors: failed };
}

async function immediateUpcomingMonday(now = new Date()) {
  const monday = upcomingMondayOnOrAfter(todayISO(now));
  return await ensureGameNight(monday);
}

async function sendInviteEmail(player, game, settings) {
  const fields = await gameMailFields(game, settings);
  const built = mail.invite({ ...fields, ...rsvpChoiceUrls(player) });
  return await notify.sendEmail({
    to: player.email,
    subject: built.subject,
    text: built.text,
    html: built.html,
    meta: { kind: 'invite', gameId: game.id, playerId: player.id },
  });
}

async function resendInviteToPlayer(playerId, now = new Date()) {
  const player = await getPlayer(playerId);
  if (!player) throw Object.assign(new Error('Player not found.'), { status: 404 });
  if (!Number(player.active)) {
    throw Object.assign(new Error(player.name + ' is not an active player.'), { status: 400 });
  }
  const email = String(player.email || '').trim();
  if (!email) {
    throw Object.assign(new Error(player.name + ' has no email address.'), { status: 400 });
  }

  const game = await nextPlayerFacingGame(todayISO(now));
  if (!game) {
    throw Object.assign(new Error('There is no upcoming game to invite them to.'), { status: 400 });
  }
  if (isOffGame(game) || game.status !== 'scheduled') {
    const state = game.status === 'skipped' ? 'skipped' : 'cancelled';
    throw Object.assign(new Error("This week's game is " + state + '.'), { status: 400 });
  }

  const st = await getSettings();
  const record = await sendInviteEmail(player, game, st);
  const delivery = notify.deliveryCounts([record]);
  await notify.log('invite_resend', {
    gameId: game.id,
    game_date: game.game_date,
    playerId: player.id,
    playerName: player.name,
    to: email,
    count: 1,
    ...delivery,
  });

  if (record.skipped) {
    throw Object.assign(new Error(record.skipReason || 'Invite was not sent.'), { status: 400, record, delivery, player, game });
  }
  if (!(record.delivered || record.stub)) {
    throw Object.assign(new Error(record.error || 'Could not send the invite.'), { status: 502, record, delivery, player, game });
  }
  return { ok: true, player, game, record, delivery };
}

/**
 * This week's Monday game (today if today is Monday), exactly as stored: scheduled, skipped or cancelled.
 * Unlike nextPlayerFacingGame, a skipped Monday is not jumped over.
 */
async function thisWeeksMondayGame(now = new Date()) {
  const monday = upcomingMondayOnOrAfter(todayISO(now));
  return await ensureGameNight(monday);
}

/** True when this week's Monday game exists and is scheduled (the "Add & send invite" button shows then). */
async function thisWeeksGameIsScheduled(now = new Date()) {
  const game = await thisWeeksMondayGame(now);
  return !!(game && game.status === 'scheduled' && !isOffGame(game));
}

/**
 * Adds a player, then sends them this week's Monday invite via resendInviteToPlayer.
 * The player is kept even when the invite can't go out (no email, inactive, this week's game skipped or cancelled, send failure).
 */
async function createPlayerAndInvite(input, now = new Date()) {
  const player = await createPlayer(input);
  const week = await thisWeeksMondayGame(now);
  if (!week || week.status !== 'scheduled' || isOffGame(week)) {
    const state = week && week.status === 'cancelled' ? 'cancelled' : 'skipped';
    return { player, sent: false, reason: "this week's game is " + state + '.' };
  }
  try {
    const result = await resendInviteToPlayer(player.id, now);
    return { player, sent: true, game: result.game, delivery: result.delivery };
  } catch (err) {
    let reason = err && err.message ? String(err.message) : 'Could not send the invite.';
    if (!/[.!?]$/.test(reason)) reason += '.';
    return { player, sent: false, reason };
  }
}

/**
 * Player ids that were successfully emailed an invite for this game, read from the per-email log
 * (job_logs job_type 'email', meta.kind 'invite'). Logs are kept 90 days, far longer than a game week.
 */
async function invitedPlayerIdsForGame(game) {
  const ids = new Set();
  if (!game) return ids;
  const rows = await getDb().all("SELECT payload FROM job_logs WHERE job_type = 'email'");
  for (const row of rows) {
    let p;
    try { p = JSON.parse(row.payload); } catch { continue; }
    const meta = p && p.meta;
    if (!meta || meta.kind !== 'invite') continue;
    if (Number(meta.gameId) !== Number(game.id)) continue;
    if (p.skipped) continue;
    if (!(p.delivered || p.stub)) continue;
    if (meta.playerId != null) ids.add(Number(meta.playerId));
  }
  return ids;
}

async function runInviteJob(now = new Date(), opts = {}) {
  let game;
  if (!opts.force) {
    game = await immediateUpcomingMonday(now);
    if (isOffGame(game) || game.status !== 'scheduled') {
      return { ok: false, reason: alreadyOffReason(game, 'invite'), game, count: 0 };
    }
  } else {
    game = await nextScheduledGame(todayISO(now));
  }
  if (!game) return { ok: false, reason: 'No upcoming scheduled game' };
  if (!opts.force) {
    const claimed = await claimJobRun('invite', game.id, 'sent');
    if (!claimed) return { ok: true, skipped: true, reason: 'Already sent for this game', game, count: 0 };
  } else {
    await claimJobRun('invite', game.id, 'sent');
  }
  const players = await listPlayers({ includeInactive: false });
  const st = await getSettings();
  const sent = [];
  const records = [];
  for (const p of players) {
    records.push(await sendInviteEmail(p, game, st));
    sent.push(p.email);
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('invite_job', { gameId: game.id, game_date: game.game_date, count: sent.length, forced: !!opts.force, ...delivery });
  return { ok: true, game, count: sent.length, recipients: sent, delivery };
}

async function runReminderJob(now = new Date(), opts = {}) {
  let game;
  if (!opts.force) {
    game = await immediateUpcomingMonday(now);
    if (isOffGame(game) || game.status !== 'scheduled') {
      return { ok: false, reason: alreadyOffReason(game, 'reminder'), game, count: 0, publicMessages: [] };
    }
  } else {
    const facing = await nextPlayerFacingGame(todayISO(now));
    if (isOffGame(facing)) return { ok: false, reason: alreadyOffReason(facing, 'reminder'), game: facing };
    game = await nextScheduledGame(todayISO(now));
  }
  if (!game) return { ok: false, reason: 'No upcoming scheduled game' };
  // Never ask people to RSVP to a full game (not even when forced). Not claimed, so it can still go if a spot opens.
  if ((await capacityFor(game)).full) {
    await notify.log('reminder_job', { gameId: game.id, count: 0, skippedFull: true, forced: !!opts.force });
    return { ok: true, skipped: true, full: true, reason: 'Game is full; no reminder sent', game, count: 0, recipients: [], publicMessages: [], delivery: notify.deliveryCounts([]) };
  }
  if (!opts.force) {
    const claimed = await claimJobRun('reminder', game.id, 'sent');
    if (!claimed) return { ok: true, skipped: true, reason: 'Already sent for this game', game, count: 0, publicMessages: [] };
  } else {
    await claimJobRun('reminder', game.id, 'sent');
  }
  const t = await tallyForGame(game);
  // Players who were already told the game is full, or who are on the waitlist, are not asked again.
  const toldFull = await gameFullNoticeIds(game.id);
  const waitlisted = await waitlistPlayerIds(game.id);
  const unanswered = t.rows
    .filter((r) => r.status === 'unanswered' && !toldFull.has(Number(r.player.id)) && !waitlisted.has(Number(r.player.id)))
    .map((r) => r.player);
  const st = await getSettings();
  const fields = await gameMailFields(game, st);
  const publicMessages = publicMessageLines(t);
  const records = [];
  for (const p of unanswered) {
    const built = mail.reminder({ ...fields, ...rsvpChoiceUrls(p), publicMessages });
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'reminder', gameId: game.id, playerId: p.id },
    }));
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('reminder_job', {
    gameId: game.id,
    count: unanswered.length,
    publicMessages,
    forced: !!opts.force,
    ...delivery,
  });
  return { ok: true, game, count: unanswered.length, recipients: unanswered.map((p) => p.email), publicMessages, delivery };
}

async function runGameDaySummaryJob(now = new Date(), opts = {}) {
  const today = todayISO(now);
  let game = await getGameByDate(today) || (weekdayUTC(today) === 1 ? await ensureGameNight(today) : null);
  if (!game && opts.force) game = await nextPlayerFacingGame(today);
  if (!game) return { ok: false, reason: 'Today is not a game night' };
  if (isOffGame(game)) return { ok: false, reason: alreadyOffReason(game, 'summary'), game };
  if (game.status !== 'scheduled') return { ok: false, reason: alreadyOffReason(game, 'summary'), game };
  if (!opts.force) {
    const claimed = await claimJobRun('game_day_summary', game.id, 'sent');
    if (!claimed) return { ok: true, skipped: true, reason: 'Already sent for this game', game, count: 0, publicMessages: [] };
  } else {
    await claimJobRun('game_day_summary', game.id, 'sent');
  }
  const st = await getSettings();
  const t = await tallyForGame(game);
  const players = await listPlayers({ includeInactive: false });
  const fields = await gameMailFields(game, st);
  const publicMessages = publicMessageLines(t);
  const coming = comingLines(t);
  const records = [];
  for (const p of players) {
    const urls = rsvpChoiceUrls(p);
    const built = mail.gameDaySummary({
      ...fields,
      ...urls,
      yesPeople: t.yesPeople,
      minimum: t.minimum,
      coming,
      publicMessages,
    });
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'game_day_summary', gameId: game.id, playerId: p.id },
    }));
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('game_day_summary_job', {
    gameId: game.id,
    game_date: game.game_date,
    count: players.length,
    publicMessages,
    forced: !!opts.force,
    ...delivery,
  });
  return { ok: true, game, count: players.length, publicMessages, delivery };
}

async function runAutoCancelJob(now = new Date(), opts = {}) {
  const st = await getSettings();
  if (!st.auto_cancel_enabled) return { ok: false, reason: 'Auto-cancel is turned off' };
  const today = todayISO(now);
  const game = await getGameByDate(today) || (weekdayUTC(today) === 1 ? await ensureGameNight(today) : null);
  if (!game) return { ok: false, reason: 'Today is not a game night' };
  if (isOffGame(game) || game.status !== 'scheduled') {
    return { ok: false, reason: alreadyOffReason(game, 'auto-cancel'), game, cancelled: false };
  }
  const cutoff = phoenixDateTime(game.game_date, st.cutoff_time);
  if (now < cutoff) {
    return { ok: false, reason: 'Cutoff has not been reached', game, cutoff: cutoff.toISOString() };
  }
  if (!opts.force) {
    const claimed = await claimJobRun('auto_cancel', game.id, 'checked');
    if (!claimed) return { ok: true, skipped: true, reason: 'Already checked for this game', cancelled: false, game };
  } else {
    await claimJobRun('auto_cancel', game.id, 'checked');
  }
  const t = await tallyForGame(game);
  if (t.yesPeople >= st.minimum_yes) {
    await notify.log('auto_cancel_job', {
      gameId: game.id,
      result: 'on',
      yesPeople: t.yesPeople,
      minimum: st.minimum_yes,
      forced: !!opts.force,
    });
    return { ok: true, cancelled: false, game, tally: t };
  }
  const cancelled = await cancelGame(game.game_date, 'Auto-cancelled: ' + t.yesPeople + ' confirmed, need ' + st.minimum_yes);
  const players = await listPlayers({ includeInactive: false });
  const built = mail.autoCancel({
    groupName: st.group_name,
    dateLabel: formatNiceDate(game.game_date),
    cutoffLabel: formatTime12(st.cutoff_time),
    yesPeople: t.yesPeople,
    minimum: st.minimum_yes,
  });
  const records = [];
  for (const p of players) {
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'auto_cancel', gameId: game.id, playerId: p.id },
    }));
    if (p.phone) {
      await notify.sendSms({ to: p.phone, text: built.text, meta: { kind: 'auto_cancel', playerId: p.id } });
    }
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('auto_cancel_job', {
    gameId: game.id,
    result: 'cancelled',
    yesPeople: t.yesPeople,
    minimum: st.minimum_yes,
    forced: !!opts.force,
    ...delivery,
  });
  return { ok: true, cancelled: true, game: cancelled, tally: t, delivery };
}


function announceDraftUrl({ subject, body, audience = 'all' }) {
  const params = new URLSearchParams({
    audience: audience || 'all',
    subject: subject || '',
    body: body || '',
  });
  return config.baseUrl + '/announce?' + params.toString();
}

function calendarGameUrl(iso) {
  const date = String(iso);
  const parts = date.split('-');
  const year = parts[0];
  const month = String(Number(parts[1]) || 1);
  return config.baseUrl + '/calendar?year=' + year + '&month=' + month + '&date=' + encodeURIComponent(date) + '#cal-details';
}

function skippedMondayAnnounceDraft(game) {
  const dateLabel = formatNiceDate(game.game_date);
  const reason = game.skip_reason || 'skipped';
  const subject = 'No poker this Monday (' + dateLabel + ')';
  const body =
    'Hi everyone,\n\n' +
    "Quick heads-up that we're off this Monday, " + dateLabel + ' (' + reason + "). We'll pick back up the following Monday.\n\n" +
    'See you next time!';
  return {
    subject,
    body,
    url: announceDraftUrl({ subject, body, audience: 'all' }),
  };
}

async function organizerPingEmails(forDate) {
  const emails = await organizerNotifyEmails();
  const seen = new Set(emails.map((e) => e.toLowerCase()));
  if (!forDate) return emails;
  const rows = await getDb().all(
    `SELECT a.email AS admin_email, p.email AS player_email
     FROM temp_organizer_grants g
     JOIN players p ON p.id = g.player_id
     LEFT JOIN admin_users a ON a.id = g.admin_user_id
     WHERE g.revoked_at IS NULL AND g.starts_on <= ? AND g.ends_on >= ?`,
    [forDate, forDate]
  );
  for (const r of rows || []) {
    const email = String(r.admin_email || r.player_email || '').trim();
    const key = email.toLowerCase();
    if (!email || seen.has(key)) continue;
    seen.add(key);
    emails.push(email);
  }
  return emails;
}

async function runSkippedMondayCheckJob(now = new Date(), opts = {}) {
  const game = await immediateUpcomingMonday(now);
  if (!game || game.status !== 'skipped') {
    return { ok: true, skipped: true, sent: false, reason: 'Upcoming Monday is not skipped', game, count: 0 };
  }
  if (!opts.force) {
    const claimed = await claimJobRun('skipped_monday_ping', game.id, 'sent');
    if (!claimed) return { ok: true, skipped: true, sent: false, reason: 'Already sent for this game', game, count: 0 };
  } else {
    await claimJobRun('skipped_monday_ping', game.id, 'sent');
  }
  const st = await getSettings();
  const emails = await organizerPingEmails(game.game_date);
  const draft = skippedMondayAnnounceDraft(game);
  const calendarUrl = calendarGameUrl(game.game_date);
  const reason = game.skip_reason || 'skipped';
  const built = mail.skippedMondayPing({
    groupName: st.group_name,
    dateLabel: formatNiceDate(game.game_date),
    shortDateLabel: formatShortDate(game.game_date),
    reason,
    announceUrl: draft.url,
    calendarUrl,
  });
  const records = [];
  for (const to of emails) {
    records.push(await notify.sendEmail({
      to,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'skipped_monday_ping', gameId: game.id },
    }));
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('skipped_monday_ping', {
    gameId: game.id,
    game_date: game.game_date,
    reason,
    recipients: emails,
    announceUrl: draft.url,
    calendarUrl,
    forced: !!opts.force,
    ...delivery,
  });
  return {
    ok: true,
    sent: true,
    game,
    count: emails.length,
    recipients: emails,
    draft,
    calendarUrl,
    delivery,
  };
}

function displayFirstName(name) {
  const s = String(name || '').trim();
  if (!s) return 'the organizer';
  return s.split(/\s+/)[0].replace(/[()]/g, '') || s;
}

async function organizerDisplayName(admin) {
  if (!admin) return 'the organizer';
  if (admin.player_id) {
    const linked = await getPlayer(admin.player_id);
    if (linked) return displayFirstName(linked.name);
  }
  const byEmail = admin.email ? await getPlayerByEmail(admin.email) : null;
  if (byEmail) return displayFirstName(byEmail.name);
  return 'the organizer';
}

function grantStatus(grant, today) {
  if (!grant) return 'missing';
  const day = today || todayISO();
  if (grant.revoked_at) return 'revoked';
  if (String(grant.ends_on) < day) return 'expired';
  if (String(grant.starts_on) > day) return 'upcoming';
  return 'active';
}

async function defaultGrantDates() {
  const game = await nextScheduledGame();
  if (game) return { starts_on: game.game_date, ends_on: addDaysISO(game.game_date, 1) };
  const start = upcomingMondayOnOrAfter(todayISO());
  return { starts_on: start, ends_on: addDaysISO(start, 1) };
}

function decorateGrant(row, today) {
  if (!row) return row;
  return { ...row, status: grantStatus(row, today || todayISO()) };
}

async function listGrants() {
  const today = todayISO();
  const rows = await getDb().all(
    `SELECT g.*, p.name AS player_name, p.email AS player_email, a.email AS admin_email
     FROM temp_organizer_grants g
     JOIN players p ON p.id = g.player_id
     LEFT JOIN admin_users a ON a.id = g.admin_user_id
     ORDER BY g.created_at DESC, g.id DESC`
  );
  return (rows || []).map((r) => decorateGrant(r, today));
}

async function currentTempOrganizerBanner() {
  const today = todayISO();
  const rows = await getDb().all(
    `SELECT g.*, p.name AS player_name
     FROM temp_organizer_grants g
     JOIN players p ON p.id = g.player_id
     WHERE g.revoked_at IS NULL AND g.ends_on >= ?
     ORDER BY g.starts_on ASC, g.id ASC`,
    [today]
  );
  const list = (rows || []).map((r) => decorateGrant(r, today)).filter((g) => g.status === 'active' || g.status === 'upcoming');
  return list[0] || null;
}

async function getGrant(id) {
  const row = await getDb().get(
    `SELECT g.*, p.name AS player_name, p.email AS player_email
     FROM temp_organizer_grants g
     JOIN players p ON p.id = g.player_id
     WHERE g.id = ?`,
    [id]
  );
  return decorateGrant(row);
}

async function getActiveGrantForAdmin(adminId, today) {
  const day = today || todayISO();
  const row = await getDb().get(
    `SELECT g.*, p.name AS player_name, p.email AS player_email
     FROM temp_organizer_grants g
     JOIN players p ON p.id = g.player_id
     WHERE g.admin_user_id = ? AND g.revoked_at IS NULL AND g.starts_on <= ? AND g.ends_on >= ?
     ORDER BY g.id DESC LIMIT 1`,
    [adminId, day, day]
  );
  return decorateGrant(row, day);
}

async function openGrantForAdmin(adminId) {
  const today = todayISO();
  const row = await getDb().get(
    `SELECT g.*, p.name AS player_name, p.email AS player_email
     FROM temp_organizer_grants g
     JOIN players p ON p.id = g.player_id
     WHERE g.admin_user_id = ? AND g.revoked_at IS NULL
     ORDER BY g.id DESC LIMIT 1`,
    [adminId]
  );
  return decorateGrant(row, today);
}

function validIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

async function grantTempOrganizer({ playerId, starts_on, ends_on, grantedBy }) {
  const player = await getPlayer(playerId);
  if (!player || !player.active) throw Object.assign(new Error('Choose an active player.'), { status: 400 });
  if (!validIsoDate(starts_on) || !validIsoDate(ends_on)) {
    throw Object.assign(new Error('Start and end dates are required.'), { status: 400 });
  }
  if (String(ends_on) < String(starts_on)) {
    throw Object.assign(new Error('The end date cannot be before the start date.'), { status: 400 });
  }
  if (String(ends_on) < todayISO()) {
    throw Object.assign(new Error('The end date cannot be in the past.'), { status: 400 });
  }
  const today = todayISO();
  const existing = await getDb().get(
    `SELECT id FROM temp_organizer_grants
     WHERE revoked_at IS NULL AND ends_on >= ? LIMIT 1`,
    [today]
  );
  if (existing) {
    throw Object.assign(new Error('A temporary organizer is already assigned. Revoke that access first.'), { status: 400 });
  }
  const ts = nowIso();
  const result = await getDb().run(
    `INSERT INTO temp_organizer_grants (player_id, admin_user_id, starts_on, ends_on, revoked_at, granted_by, created_at, updated_at)
     VALUES (?, NULL, ?, ?, NULL, ?, ?, ?)`,
    [player.id, starts_on, ends_on, grantedBy || null, ts, ts]
  );
  const grant = await getGrant(result.lastInsertRowid);
  const setupToken = require('./setup-token');
  const endMs = Date.parse(ends_on + 'T23:59:59-07:00') - Date.now();
  const ttlMs = Math.max(7 * 24 * 60 * 60 * 1000, endMs);
  const created = await setupToken.createToken({ purpose: 'temp', grantId: grant.id, source: 'temp', ttlMs });
  return { grant, token: created.token, setupPath: '/setup/' + created.token, expiresAt: created.expiresAt };
}

async function revokeGrant(id) {
  const grant = await getGrant(id);
  if (!grant) throw Object.assign(new Error('That temporary organizer assignment was not found.'), { status: 404 });
  if (grant.revoked_at) return decorateGrant(grant);
  await getDb().run(
    'UPDATE temp_organizer_grants SET revoked_at = ?, updated_at = ? WHERE id = ?',
    [nowIso(), nowIso(), id]
  );
  return await getGrant(id);
}

async function completeTempSetup(token, { email, passwordHash }) {
  const setupToken = require('./setup-token');
  const { createAdmin, getAdminByEmail, getAdminById } = require('./auth');
  const checked = await setupToken.inspectToken(token);
  if (!checked.ok) return checked;
  if (checked.purpose !== 'temp' || !checked.grantId) {
    return { ok: false, reason: 'invalid' };
  }
  const grant = await getGrant(checked.grantId);
  if (!grant || grant.revoked_at || grant.status === 'expired') {
    return { ok: false, reason: 'expired' };
  }
  const normalized = String(email || '').trim();
  const clash = await getAdminByEmail(normalized);
  let admin;
  if (grant.admin_user_id) {
    if (clash && Number(clash.id) !== Number(grant.admin_user_id)) {
      throw Object.assign(new Error('That email is already in use.'), { status: 400 });
    }
    await getDb().run('UPDATE admin_users SET email = ?, password_hash = ?, player_id = ?, role = ? WHERE id = ?', [
      normalized,
      passwordHash,
      grant.player_id,
      'temp',
      grant.admin_user_id,
    ]);
    admin = await getAdminById(grant.admin_user_id);
  } else if (clash && clash.role === 'temp' && Number(clash.player_id) === Number(grant.player_id)) {
    await getDb().run('UPDATE admin_users SET email = ?, password_hash = ? WHERE id = ?', [
      normalized,
      passwordHash,
      clash.id,
    ]);
    admin = await getAdminById(clash.id);
    await getDb().run('UPDATE temp_organizer_grants SET admin_user_id = ?, updated_at = ? WHERE id = ?', [
      admin.id,
      nowIso(),
      grant.id,
    ]);
  } else if (clash) {
    throw Object.assign(new Error('That email is already in use.'), { status: 400 });
  } else {
    admin = await createAdmin(normalized, passwordHash, { role: 'temp', playerId: grant.player_id });
    await getDb().run('UPDATE temp_organizer_grants SET admin_user_id = ?, updated_at = ? WHERE id = ?', [
      admin.id,
      nowIso(),
      grant.id,
    ]);
  }
  const consumed = await setupToken.consumeToken(token);
  if (!consumed.ok) return consumed;
  return { ok: true, admin, grant: await getGrant(grant.id) };
}

module.exports = {
  DEFAULT_SETTINGS,
  ensureSettings,
  getSettings,
  updateSettings,
  listPlayers,
  getPlayer,
  getPlayerByEmail,
  getPlayerByToken,
  createPlayer,
  updatePlayer,
  deletePlayer,
  rotatePlayerToken,
  rsvpUrl,
  rsvpChoiceUrls,
  claimJobRun,
  jobRunExists,
  themeOf,
  setGameTheme,
  sendThemeUpdate,
  THEME_TITLE_MAX,
  THEME_NOTE_MAX,
  getGameByDate,
  getGame,
  ensureGameNight,
  ensureUpcomingGames,
  skipGame,
  restoreGame,
  cancelGame,
  updateGameTimes,
  parseHostChoice,
  telHref,
  locationFrom,
  locationFromHost,
  resolveLocation,
  effectiveVenue,
  listHosts,
  getHost,
  getDefaultHost,
  createHost,
  updateHost,
  setDefaultHost,
  deleteHost,
  hostSelectState,
  nextScheduledGame,
  nextPlayerFacingGame,
  notifyPlayersOfCancellation,
  notifyPlayersOfReinstate,
  reinstateUpcomingGame,
  cancelUpcomingGame,
  gamesInMonth,
  upcomingList,
  partyFor,
  tallyForGame,
  getRsvp,
  saveRsvp,
  headcountForGame,
  capacityFor,
  syncGameCapacity,
  sendGameFullEmails,
  listWaitlist,
  waitlistPosition,
  joinWaitlist,
  leaveWaitlist,
  notifyWaitlistSpotOpened,
  MAX_PLAYERS_LIMIT,
  publicWhosPlaying,
  normalizePlayerIds,
  recipientsForAnnouncement,
  previewAnnouncement,
  sendAnnouncement,
  sendTestAnnouncement,
  listAnnouncements,
  scheduleAnnouncement,
  listScheduledAnnouncements,
  getScheduledAnnouncement,
  cancelScheduledAnnouncement,
  runScheduledAnnouncementsJob,
  runPendingMessageNotifyJob,
  organizerNotifyEmails,
  MESSAGE_NOTIFY_QUIET_MS,
  audienceLabel,
  sendInviteEmail,
  resendInviteToPlayer,
  thisWeeksMondayGame,
  thisWeeksGameIsScheduled,
  createPlayerAndInvite,
  invitedPlayerIdsForGame,
  runInviteJob,
  runReminderJob,
  runGameDaySummaryJob,
  runAutoCancelJob,
  runSkippedMondayCheckJob,
  skippedMondayAnnounceDraft,
  publicMessageLines,
  holidaySkipReason,
  displayFirstName,
  organizerDisplayName,
  grantStatus,
  defaultGrantDates,
  listGrants,
  currentTempOrganizerBanner,
  getGrant,
  getActiveGrantForAdmin,
  openGrantForAdmin,
  grantTempOrganizer,
  revokeGrant,
  completeTempSetup,
};
