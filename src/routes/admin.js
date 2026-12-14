'use strict';

const express = require('express');
const auth = require('../auth');
const svc = require('../services');
const events = require('../events');
const { holidayOnDate } = require('../holidays');
const {
  todayISO,
  formatNiceDate,
  formatTime12,
  phoenixNowLocal,
  weekdayName,
  daysInMonth,
  monthLabel,
  addDaysISO,
  weekdayUTC,
} = require('../dates');
const notify = require('../notify');
const backup = require('../backup');
const { getDb } = require('../db');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { config } = require('../config');

const router = express.Router();

function rejectPastGameDate(date) {
  if (!date) return;
  if (String(date) < todayISO()) {
    throw Object.assign(new Error('Past dates cannot be edited.'), { status: 400 });
  }
}

function notifiedFlash(prefix, delivery) {
  const bit = notify.formatDelivery(delivery);
  if (!bit) return prefix;
  return prefix + ' ' + bit + '.';
}

router.use(auth.requireAdmin);
router.use(auth.requireCsrf);

router.get('/', async (req, res) => {
  await svc.ensureUpcomingGames(16);
  const game = await svc.nextPlayerFacingGame();
  const tally = game ? await svc.tallyForGame(game) : null;
  const settings = await svc.getSettings();
  const hosts = await svc.listHosts();
  const location = game ? svc.locationFrom(game, settings, hosts) : svc.locationFrom(null, settings, hosts);
  const invitedIds = game && game.status === 'scheduled' ? await svc.invitedPlayerIdsForGame(game) : new Set();
  const waitlist = game && game.status === 'scheduled' ? await svc.listWaitlist(game.id) : [];
  const eventRows = [];
  for (const event of await events.listUpcomingEvents()) {
    eventRows.push({ event, tally: await events.tallyForEvent(event) });
  }
  res.render('admin/dashboard', {
    title: 'Dashboard',
    nav: 'dashboard',
    eventRows,
    game,
    tally,
    invitedIds,
    waitlist,
    settings,
    hosts,
    location,
    hostSelect: game ? svc.hostSelectState(game, hosts) : { selected: '', customVenue: '' },
    venue: location.name,
    formatNiceDate,
    formatTime12,
  });
});

router.post('/dashboard/host', async (req, res) => {
  try {
    const game = await svc.nextPlayerFacingGame();
    if (!game) throw Object.assign(new Error('There is no upcoming game to update.'), { status: 400 });
    rejectPastGameDate(game.game_date);
    await svc.updateGameTimes(game.game_date, game.start_time, game.end_time, {
      hostChoice: req.body.host_id,
      venue: req.body.venue,
    });
    req.flash('ok', 'Host updated.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/#game');
});

router.post('/dashboard/rsvp/:playerId', async (req, res, next) => {
  try {
    if (!req.actor || !req.actor.canOverrideRsvp) {
      const err = new Error('You cannot change another player\'s RSVP.');
      err.status = 403;
      return next(err);
    }
    const game = await svc.nextPlayerFacingGame();
    if (!game || game.status !== 'scheduled') {
      throw Object.assign(new Error('There is no upcoming scheduled game to change an RSVP for.'), { status: 400 });
    }
    const setByName = await svc.organizerDisplayName(req.admin);
    await svc.saveRsvp(req.params.playerId, game.id, {
      status: req.body.status,
      party_size: req.body.party_size,
      setBy: { name: setByName, kind: req.actor.isOwner ? 'organizer' : 'temp_organizer' },
      // The dashboard asks "over the cap, add anyway?" first and sends over_cap_ok=1 once confirmed.
      allowOverCap: req.body.over_cap_ok === '1',
    });
    req.flash('ok', 'RSVP updated.');
  } catch (err) {
    if (err.status === 403) return next(err);
    if (err.code === 'game_full') {
      req.flash('error', 'That would put the game over the max of ' + err.cap + ' players. Confirm the over-the-cap prompt to add them anyway.');
      return res.redirect('/#attendees');
    }
    req.flash('error', err.message);
  }
  res.redirect('/#attendees');
});

router.post('/dashboard/resend-invite/:playerId', async (req, res) => {
  try {
    const result = await svc.resendInviteToPlayer(req.params.playerId);
    req.flash('ok', 'Invite sent to ' + result.player.name + '.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/#attendees');
});

router.post('/dashboard/cancel', async (req, res) => {
  try {
    const game = await svc.nextPlayerFacingGame();
    if (!game || game.status !== 'scheduled') {
      throw Object.assign(new Error('There is no upcoming scheduled game to cancel.'), { status: 400 });
    }
    if (String(game.game_date) < todayISO()) {
      throw Object.assign(new Error('Past dates cannot be edited.'), { status: 400 });
    }
    const cancelledBy = await svc.organizerDisplayName(req.admin);
    const cancelled = await svc.cancelUpcomingGame(game.game_date, {
      reason: req.body.reason,
      cancelledBy,
    });
    req.flash('ok', notifiedFlash('Game cancelled.', cancelled.delivery));
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/#game');
});

router.post('/dashboard/reinstate', async (req, res) => {
  try {
    const game = await svc.nextPlayerFacingGame();
    if (!game || game.status !== 'cancelled') {
      throw Object.assign(new Error('There is no cancelled game to reinstate.'), { status: 400 });
    }
    if (String(game.game_date) < todayISO()) {
      throw Object.assign(new Error('Past dates cannot be edited.'), { status: 400 });
    }
    const restored = await svc.reinstateUpcomingGame(game.game_date);
    req.flash('ok', notifiedFlash('Game reinstated.', restored.delivery));
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/#game');
});

router.get('/players', async (req, res) => {
  const players = await svc.listPlayers({ includeInactive: true });
  const editing = req.query.edit ? await svc.getPlayer(req.query.edit) : null;
  const grantDefaults = await svc.defaultGrantDates();
  const canInviteNewPlayer = !editing && (await svc.thisWeeksGameIsScheduled());
  res.render('admin/players', {
    canInviteNewPlayer,
    title: 'Players',
    nav: 'players',
    players,
    editing,
    rsvpUrl: svc.rsvpUrl,
    grants: await svc.listGrants(),
    grantDefaults,
    pendingSetupLink: req.session.pendingSetupLink || null,
    formatNiceDate,
  });
});

router.post('/players', async (req, res) => {
  const wantsInvite = req.body.action === 'add_and_invite';
  if (wantsInvite) {
    const email = String(req.body.email || '').trim();
    if (!email) {
      req.flash('error', 'Enter an email address to add the player and send an invite.');
      return res.redirect('/players');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      req.flash('error', 'Enter a valid email address to add the player and send an invite.');
      return res.redirect('/players');
    }
  }
  try {
    if (wantsInvite) {
      const result = await svc.createPlayerAndInvite({
        name: req.body.name,
        email: req.body.email,
        phone: req.body.phone,
        active: req.body.active !== '0',
      });
      if (result.sent) {
        req.flash('ok', 'Added ' + result.player.name + " and sent this week's invite.");
      } else {
        req.flash('info', 'Player added. Invite not sent: ' + result.reason);
      }
      return res.redirect('/players');
    }
    await svc.createPlayer({
      name: req.body.name,
      email: req.body.email,
      phone: req.body.phone,
      active: req.body.active !== '0',
    });
    req.flash('ok', 'Player added.');
    res.redirect('/players');
  } catch (err) {
    req.flash('error', err.message);
    res.redirect('/players');
  }
});

router.post('/players/grant-organizer', auth.requireOwner, async (req, res) => {
  try {
    const result = await svc.grantTempOrganizer({
      playerId: req.body.grant_player_id,
      starts_on: req.body.starts_on,
      ends_on: req.body.ends_on,
      grantedBy: req.admin && req.admin.id,
    });
    req.session.pendingSetupLink = {
      url: config.baseUrl + result.setupPath,
      path: result.setupPath,
      playerName: result.grant.player_name,
      startsOn: result.grant.starts_on,
      endsOn: result.grant.ends_on,
      expiresAt: result.expiresAt,
    };
    req.flash('ok', 'Temporary organizer access granted to ' + result.grant.player_name + '. Copy the one-time setup link below and send it to them.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/players#temp-organizer');
});

router.post('/players/:id', async (req, res) => {
  try {
    await svc.updatePlayer(req.params.id, {
      name: req.body.name,
      email: req.body.email,
      phone: req.body.phone,
      active: req.body.active === '1' || req.body.active === 'on',
    });
    req.flash('ok', 'Player updated.');
    res.redirect('/players');
  } catch (err) {
    req.flash('error', err.message);
    res.redirect('/players?edit=' + encodeURIComponent(req.params.id));
  }
});

router.post('/players/:id/delete', auth.requireOwner, async (req, res) => {
  try {
    const p = await svc.deletePlayer(req.params.id);
    req.flash('ok', 'Removed ' + p.name + '.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/players');
});

router.post('/players/:id/rotate-token', async (req, res) => {
  try {
    await svc.rotatePlayerToken(req.params.id);
    req.flash('ok', 'A new private RSVP link was created. The old link no longer works.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/players?edit=' + encodeURIComponent(req.params.id) + '#player-form');
});

router.post('/players/grants/:grantId/revoke', auth.requireOwner, async (req, res) => {
  try {
    const grant = await svc.revokeGrant(req.params.grantId);
    if (req.session.pendingSetupLink && grant && req.session.pendingSetupLink.playerName === grant.player_name) {
      req.session.pendingSetupLink = null;
    }
    req.flash('ok', 'Temporary organizer access for ' + grant.player_name + ' has been revoked.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/players#temp-organizer');
});

router.get('/calendar', async (req, res) => {
  const today = todayISO();
  const now = new Date();
  let year = Number(req.query.year) || Number(today.slice(0, 4));
  let month = Number(req.query.month) || Number(today.slice(5, 7));
  if (month < 1) {
    month = 12;
    year -= 1;
  }
  if (month > 12) {
    month = 1;
    year += 1;
  }
  await svc.gamesInMonth(year, month);
  const monthStart = year + '-' + String(month).padStart(2, '0') + '-01';
  const monthEnd = year + '-' + String(month).padStart(2, '0') + '-' + String(daysInMonth(year, month)).padStart(2, '0');
  const monthEvents = await events.eventsInRange(monthStart, monthEnd);
  const eventsByDate = {};
  for (const e of monthEvents) (eventsByDate[e.event_date] = eventsByDate[e.event_date] || []).push(e);
  const requested = req.query.date || null;
  const selected = requested && requested >= today ? requested : null;
  const selectedGame = selected ? await svc.getGameByDate(selected) : null;
  const selectedHoliday = selected ? holidayOnDate(selected) : null;
  const startPad = weekdayUTC(year + '-' + String(month).padStart(2, '0') + '-01');
  const dim = daysInMonth(year, month);
  const days = [];
  for (let i = 0; i < startPad; i++) days.push({ pad: true });
  for (let d = 1; d <= dim; d++) {
    const iso = year + '-' + String(month).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    const game = weekdayUTC(iso) === 1 ? await svc.getGameByDate(iso) : null;
    const hol = holidayOnDate(iso);
    const isPast = iso < today;
    days.push({
      pad: false,
      iso,
      day: d,
      isMonday: weekdayUTC(iso) === 1,
      isToday: iso === today,
      isPast,
      selected: !isPast && iso === selected,
      game,
      holiday: hol,
      events: eventsByDate[iso] || [],
    });
  }
  const settings = await svc.getSettings();
  const hosts = await svc.listHosts();
  const selectedInviteSent = selectedGame ? await svc.jobRunExists('invite', selectedGame.id) : false;
  const upcoming = await svc.upcomingList(8);
  const prev = month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
  const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  res.render('admin/calendar', {
    title: 'Calendar',
    nav: 'calendar',
    year,
    month,
    monthLabel: monthLabel(year, month),
    days,
    prev,
    next,
    selected,
    selectedGame,
    selectedHoliday,
    selectedEvents: selected ? (eventsByDate[selected] || []) : [],
    selectedIsMonday: selected ? weekdayUTC(selected) === 1 : false,
    selectedInviteSent,
    monthEvents,
    themeMax: { title: svc.THEME_TITLE_MAX, note: svc.THEME_NOTE_MAX },
    settings,
    hosts,
    location: selectedGame ? svc.locationFrom(selectedGame, settings, hosts) : svc.locationFrom(null, settings, hosts),
    hostSelect: selectedGame ? svc.hostSelectState(selectedGame, hosts) : { selected: '', customVenue: '' },
    upcoming,
    formatNiceDate,
    formatTime12,
    weekdayUTC,
  });
});

router.post('/calendar/skip', async (req, res) => {
  const date = req.body.date;
  const year = req.body.year;
  const month = req.body.month;
  try {
    if (!date) throw Object.assign(new Error('Select a date first'), { status: 400 });
    rejectPastGameDate(date);
    const hol = holidayOnDate(date);
    await svc.skipGame(date, hol ? svc.holidaySkipReason(hol) : 'Organizer skipped');
    req.flash('ok', 'No game on ' + formatNiceDate(date) + '.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/calendar?year=' + year + '&month=' + month + '#calendar');
});

router.post('/calendar/restore', async (req, res) => {
  const date = req.body.date;
  const year = req.body.year;
  const month = req.body.month;
  try {
    if (!date) throw Object.assign(new Error('Select a date first'), { status: 400 });
    rejectPastGameDate(date);
    await svc.restoreGame(date);
    req.flash('ok', 'Game restored on ' + formatNiceDate(date) + '.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/calendar?year=' + year + '&month=' + month + '#calendar');
});

// Give a Monday a theme ("Poker & Pizza Night") or clear it. It stays the regular game.
router.post('/calendar/theme', async (req, res) => {
  const date = req.body.date;
  const year = req.body.year;
  const month = req.body.month;
  try {
    if (!date) throw Object.assign(new Error('Select a Monday first'), { status: 400 });
    rejectPastGameDate(date);
    if (weekdayUTC(date) !== 1) throw Object.assign(new Error('Themes are for Monday games.'), { status: 400 });
    const clearing = req.body.action === 'clear';
    const game = await svc.setGameTheme(date, clearing ? {} : { title: req.body.theme_title, note: req.body.theme_note });
    req.flash('ok', game.theme_title ? 'Saved "' + game.theme_title + '" for ' + formatNiceDate(date) + '.' : 'Title cleared for ' + formatNiceDate(date) + '.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/calendar?year=' + year + '&month=' + month + (date ? '&date=' + encodeURIComponent(date) : '') + '#cal-details');
});

router.post('/calendar/theme/notify', async (req, res) => {
  const date = req.body.date;
  const year = req.body.year;
  const month = req.body.month;
  try {
    if (!date) throw Object.assign(new Error('Select a Monday first'), { status: 400 });
    const result = await svc.sendThemeUpdate(date);
    req.flash('ok', notifiedFlash('Update sent to ' + result.count + ' player' + (result.count === 1 ? '' : 's') + '.', result.delivery));
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/calendar?year=' + year + '&month=' + month + (date ? '&date=' + encodeURIComponent(date) : '') + '#cal-details');
});

router.post('/calendar/times', async (req, res) => {
  const date = req.body.date;
  const year = req.body.year;
  const month = req.body.month;
  try {
    if (date && req.body.night_start && req.body.night_end) {
      rejectPastGameDate(date);
      await svc.updateGameTimes(date, req.body.night_start, req.body.night_end, {
        hostChoice: req.body.host_id,
        venue: req.body.venue,
      });
      req.flash('ok', 'Time and host updated for ' + formatNiceDate(date) + '.');
    } else if (req.body.default_start_time && req.body.default_end_time) {
      if (!req.actor || !req.actor.isOwner) {
        throw Object.assign(new Error('Only the main organizer can change the default game times.'), { status: 403 });
      }
      await svc.updateSettings({
        default_start_time: req.body.default_start_time,
        default_end_time: req.body.default_end_time,
        applyTimesToFuture: true,
      });
      req.flash('ok', 'Default game times saved and applied to upcoming scheduled nights.');
    }
  } catch (err) {
    req.flash('error', err.message);
  }
  const hash = date ? '#cal-details' : '#calendar';
  const q = '/calendar?year=' + year + '&month=' + month + (date ? '&date=' + encodeURIComponent(date) : '') + hash;
  res.redirect(q);
});

function announceFormParams(source = {}) {
  const params = new URLSearchParams({
    audience: source.audience || 'all',
    subject: source.subject || '',
    body: source.body || '',
  });
  const testEmail = source.test_email != null ? String(source.test_email).trim() : '';
  if (testEmail) params.set('test_email', testEmail);
  const sendAtLocal = source.send_at_local != null ? String(source.send_at_local).trim() : '';
  if (sendAtLocal) params.set('send_at_local', sendAtLocal);
  for (const id of svc.normalizePlayerIds(source.player_ids)) {
    params.append('player_ids', String(id));
  }
  return params;
}

router.get('/announce', async (req, res) => {
  const game = await svc.nextScheduledGame();
  const audience = req.query.audience || 'yes';
  const groupName = res.locals.groupName || 'Poker Group';
  const subject = req.query.subject != null ? String(req.query.subject) : (groupName + ' update');
  const body = req.query.body != null ? String(req.query.body) : ('Hey everyone — quick note from ' + groupName + '.');
  const playerIds = svc.normalizePlayerIds(req.query.player_ids);
  const players = await svc.listPlayers({ includeInactive: false });
  const preview = await svc.previewAnnouncement({
    gameId: game && game.id,
    audience,
    subject,
    body,
    playerIds,
  });
  const audienceCounts = { all: players.length, yes: 0, no: 0 };
  if (game) {
    const t = await svc.tallyForGame(game, players);
    audienceCounts.yes = t.rows.filter((r) => r.status === 'yes').length;
    audienceCounts.no = t.rows.filter((r) => r.status === 'no').length;
  }
  const queryEmail = req.query.test_email != null ? String(req.query.test_email).trim() : '';
  const testEmail = queryEmail || (req.admin && req.admin.email) || '';
  const sendAtLocal = req.query.send_at_local != null ? String(req.query.send_at_local) : '';
  res.render('admin/announce', {
    title: 'Announce',
    nav: 'announce',
    game,
    preview,
    audience,
    subject,
    body,
    players,
    playerIds,
    audienceCounts,
    testEmail,
    sendAtLocal,
    scheduleMin: phoenixNowLocal(),
    scheduled: await svc.listScheduledAnnouncements({ status: 'pending' }),
    history: await svc.listAnnouncements(10),
    formatNiceDate,
    formatTime12,
  });
});

router.post('/announce/preview', async (req, res) => {
  res.redirect('/announce?' + announceFormParams(req.body).toString());
});

router.post('/announce/test', async (req, res) => {
  try {
    const game = await svc.nextScheduledGame();
    const result = await svc.sendTestAnnouncement({
      to: req.body.test_email,
      gameId: game && game.id,
      subject: req.body.subject,
      body: req.body.body,
    });
    req.flash('ok', notifiedFlash('Test announcement sent.', result.delivery) || ('Test announcement sent to ' + result.to + '.'));
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/announce?' + announceFormParams(req.body).toString());
});

router.post('/announce/schedule', async (req, res) => {
  try {
    const result = await svc.scheduleAnnouncement({
      audience: req.body.audience,
      subject: req.body.subject,
      body: req.body.body,
      playerIds: req.body.player_ids,
      sendAtLocal: req.body.send_at_local,
      createdBy: req.admin && req.admin.email,
    });
    req.flash('ok', 'Scheduled for ' + result.sendAtLabel + '.');
    return res.redirect('/announce');
  } catch (err) {
    req.flash('error', err.message);
    return res.redirect('/announce?' + announceFormParams(req.body).toString());
  }
});

router.post('/announce/scheduled/:id/cancel', async (req, res) => {
  try {
    await svc.cancelScheduledAnnouncement(req.params.id);
    req.flash('ok', 'Scheduled announcement cancelled.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/announce');
});

router.post('/announce/send', async (req, res) => {
  try {
    const game = await svc.nextScheduledGame();
    const result = await svc.sendAnnouncement({
      gameId: game && game.id,
      audience: req.body.audience,
      subject: req.body.subject,
      body: req.body.body,
      playerIds: req.body.player_ids,
    });
    req.flash('ok', notifiedFlash('Announcement sent.', result.delivery) || ('Announcement sent to ' + result.count + '.'));
    return res.redirect('/announce');
  } catch (err) {
    req.flash('error', err.message);
    return res.redirect('/announce?' + announceFormParams(req.body).toString());
  }
});

router.get('/settings/backup', auth.requireOwner, async (req, res, next) => {
  let tmp = null;
  try {
    const db = getDb();
    if (db.dialect !== 'sqlite') {
      const err = new Error('Database backups are available for the SQLite file on this server.');
      err.status = 400;
      throw err;
    }
    tmp = path.join(os.tmpdir(), 'poker-group-backup-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.db');
    backup.writeSqliteSnapshot(db, tmp);
    const filename = backup.backupFilename();
    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.sendFile(path.resolve(tmp), (err) => {
      fs.unlink(tmp, () => {});
      tmp = null;
      if (err && !res.headersSent) next(err);
    });
  } catch (err) {
    if (tmp) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    next(err);
  }
});

router.get('/settings', auth.requireOwner, async (req, res) => {
  const hosts = await svc.listHosts();
  const editId = Number(req.query.editHost);
  const editingHost = editId ? hosts.find((h) => h.id === editId) || null : null;
  res.render('admin/settings', {
    title: 'Settings',
    nav: 'settings',
    settings: await svc.getSettings(),
    hosts,
    editingHost,
    weekdayName,
    logs: (await notify.recentLogs(12)).map((row) => notify.formatLogLine(row)),
  });
});

router.post('/settings', auth.requireOwner, async (req, res) => {
  try {
    await svc.updateSettings({
      group_name: req.body.group_name,
      invite_weekday: req.body.invite_weekday,
      invite_time: req.body.invite_time,
      remind_weekday: req.body.remind_weekday,
      remind_time: req.body.remind_time,
      auto_cancel_enabled: req.body.auto_cancel_enabled === '1' || req.body.auto_cancel_enabled === 'on',
      cutoff_time: req.body.cutoff_time,
      minimum_yes: req.body.minimum_yes,
      max_players: req.body.max_players == null ? '' : req.body.max_players,
      default_start_time: req.body.default_start_time,
      default_end_time: req.body.default_end_time,
      applyTimesToFuture: true,
    });
    req.flash('ok', 'Settings saved.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/settings');
});

router.post('/settings/hosts', auth.requireOwner, async (req, res) => {
  try {
    await svc.createHost({
      name: req.body.name,
      address: req.body.address,
      phone: req.body.phone,
      is_default: req.body.is_default === '1' || req.body.is_default === 'on',
    });
    req.flash('ok', 'Host saved.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/settings#hosts');
});

router.post('/settings/hosts/:id', auth.requireOwner, async (req, res) => {
  try {
    await svc.updateHost(req.params.id, {
      name: req.body.name,
      address: req.body.address,
      phone: req.body.phone,
      is_default: req.body.is_default === '1' || req.body.is_default === 'on',
    });
    req.flash('ok', 'Host updated.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/settings#hosts');
});

router.post('/settings/hosts/:id/default', auth.requireOwner, async (req, res) => {
  try {
    await svc.setDefaultHost(req.params.id);
    req.flash('ok', 'Default host updated.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/settings#hosts');
});

router.post('/settings/hosts/:id/delete', auth.requireOwner, async (req, res) => {
  try {
    await svc.deleteHost(req.params.id);
    req.flash('ok', 'Host deleted.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/settings#hosts');
});

router.post('/settings/job/:kind', auth.requireOwner, async (req, res) => {
  const kind = req.params.kind;
  let result;
  const force = { force: true };
  if (kind === 'invite') result = await svc.runInviteJob(new Date(), force);
  else if (kind === 'reminder') result = await svc.runReminderJob(new Date(), force);
  else if (kind === 'game-day-summary') result = await svc.runGameDaySummaryJob(new Date(), force);
  else if (kind === 'auto-cancel') result = await svc.runAutoCancelJob(new Date(), force);
  else if (kind === 'skipped-monday-check') result = await svc.runSkippedMondayCheckJob(new Date(), force);
  else {
    req.flash('error', 'Unknown job.');
    return res.redirect('/settings');
  }
  if (!result.ok || result.full) {
    req.flash('info', result.reason || 'No action taken.');
  } else if (kind === 'skipped-monday-check' && !result.sent) {
    req.flash('info', result.reason || 'No action taken.');
  } else if (kind === 'auto-cancel') {
    if (result.cancelled) req.flash('ok', notifiedFlash('Game auto-cancelled.', result.delivery));
    else req.flash('ok', 'Enough people confirmed. Game stays on.');
  } else {
    const label = kind.replace(/-/g, ' ') + ' job.';
    req.flash('ok', notifiedFlash(label.charAt(0).toUpperCase() + label.slice(1), result.delivery) || ('Ran ' + label));
  }
  res.redirect('/settings#testing-tools');
});

router.post('/settings/test-email', auth.requireOwner, async (req, res) => {
  const to = (req.admin && req.admin.email) || '';
  const result = await notify.sendTestEmail(to);
  if (result.ok) req.flash('ok', result.message || 'Test email sent.');
  else req.flash('error', result.error || 'Could not send the test email.');
  res.redirect('/settings#testing-tools');
});

module.exports = router;
