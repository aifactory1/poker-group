'use strict';

/**
 * Special events: occasional one-off get-togethers (a quarterly dinner, say) with RSVP.
 *
 * Everything here uses its own tables (events, event_rsvps, event_invites) and its own
 * email templates. Nothing in this file reads or writes game_nights, rsvps or job_runs,
 * so the weekly Monday game and its jobs are unaffected.
 */

const { getDb, nowIso } = require('./db');
const svc = require('./services');
const notify = require('./notify');
const mail = require('./email-templates');
const { config } = require('./config');
const {
  todayISO,
  addDaysISO,
  formatNiceDate,
  formatEventDay,
  formatTime12,
  phoenixDateTime,
  phoenixNowLocal,
  formatShortDate,
} = require('./dates');

const REMINDER_TIME = '10:00'; // Phoenix wall time on the reminder day
const REMINDER_DAYS_BEFORE_EVENT = 2;
const DEFAULT_DEADLINE_DAYS_BEFORE = 2;
const DEFAULT_INVITE_DAYS_BEFORE = 7;
const DEFAULT_INVITE_TIME = '10:00';
const POKER_DEFAULT_TITLE = 'Poker Night';
const POKER_DEFAULT_START = '19:30';

function normalizeType(v) {
  return String(v || '').trim().toLowerCase() === 'poker' ? 'poker' : 'event';
}

function isPoker(event) {
  return !!event && event.event_type === 'poker';
}
const MESSAGE_NOTIFY_QUIET_MS = svc.MESSAGE_NOTIFY_QUIET_MS || 2 * 60 * 1000;

function httpError(message, status) {
  return Object.assign(new Error(message), { status: status || 400 });
}

function isIsoDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) return false;
  const d = new Date(v + 'T12:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function isHHMM(v) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
}

function phoenixLocal(now = new Date()) {
  return phoenixNowLocal(now).slice(0, 16);
}

/** "Fri Jan 1, 10:00 AM" for a Phoenix local "YYYY-MM-DDTHH:MM". */
function localLabel(local) {
  if (!local) return '';
  return formatEventDay(local.slice(0, 10)) + ', ' + formatTime12(local.slice(11, 16));
}

/** "Fri Jan 1" for a Phoenix local datetime. */
function localDayLabel(local) {
  return local ? formatEventDay(local.slice(0, 10)) : '';
}

/** 'YYYY-MM-DDTHH:MM' in Phoenix, from a stored UTC ISO timestamp. */
function instantToLocal(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return phoenixNowLocal(d).slice(0, 16);
}

/**
 * What the admin pages say about the invite:
 *   scheduled: "Invite scheduled for Fri Jan 1, 10:00 AM"
 *   sent:      "Invites emailed Fri Jan 1"
 *   unsent:    "No invites emailed yet." (existing events left for the organizer to send)
 */
function inviteStatusText(event) {
  if (!event) return '';
  if (inviteScheduled(event)) return 'Invite scheduled for ' + localLabel(event.invite_send_at);
  const sentAt = event.invite_batch_sent_at || event.invited_at;
  if (sentAt) return 'Invites emailed ' + dayLabelOfInstant(sentAt);
  return 'No invites emailed yet.';
}

function dayLabelOfInstant(iso) {
  if (!iso) return '';
  return formatEventDay(todayISO(new Date(iso)));
}

/** Default invite send: 7 days before the event at 10:00 AM. */
function defaultInviteSendLocal(eventDate) {
  return addDaysISO(eventDate, -DEFAULT_INVITE_DAYS_BEFORE) + 'T' + DEFAULT_INVITE_TIME;
}

function inviteScheduled(event) {
  return !!(event && event.invite_send_at && !event.invite_batch_sent_at);
}

/** "scheduled" | "sent" | "unsent", for the admin pages. */
function inviteState(event, invitedCount) {
  if (inviteScheduled(event)) return 'scheduled';
  if ((event && (event.invite_batch_sent_at || event.invited_at)) || invitedCount) return 'sent';
  return 'unsent';
}

function hasEmail(player) {
  return !!String((player && player.email) || '').trim();
}

// ---------- reading ----------

async function getEvent(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return undefined;
  return await getDb().get('SELECT * FROM events WHERE id = ?', [n]);
}

function eventStart(event) {
  return phoenixDateTime(event.event_date, event.start_time);
}

function isPast(event, now = new Date()) {
  return event.event_date < todayISO(now);
}

async function listUpcomingEvents(now = new Date()) {
  return await getDb().all(
    `SELECT * FROM events WHERE status = 'scheduled' AND event_date >= ?
     ORDER BY event_date ASC, start_time ASC, id ASC`,
    [todayISO(now)]
  );
}

async function listOtherEvents(now = new Date(), limit = 20) {
  return await getDb().all(
    `SELECT * FROM events WHERE status <> 'scheduled' OR event_date < ?
     ORDER BY event_date DESC, id DESC LIMIT ?`,
    [todayISO(now), limit]
  );
}

/** Scheduled events with a date in [startIso, endIso], for the calendar. */
async function eventsInRange(startIso, endIso) {
  return await getDb().all(
    `SELECT * FROM events WHERE status = 'scheduled' AND event_date >= ? AND event_date <= ?
     ORDER BY event_date ASC, start_time ASC, id ASC`,
    [startIso, endIso]
  );
}

function whenShort(event) {
  return formatEventDay(event.event_date) + ', ' + formatTime12(event.start_time);
}

function eventUrls(player, event) {
  const base = config.baseUrl + '/rsvp/' + player.rsvp_token + '/event/' + event.id;
  return {
    rsvpUrl: base,
    yesUrl: base + '?choice=yes',
    noUrl: base + '?choice=no',
    whosUrl: base + '/whos',
  };
}

async function eventMailFields(event, settings) {
  const st = settings || await svc.getSettings();
  return {
    groupName: st.group_name,
    title: event.title,
    whenShort: whenShort(event),
    dateLabel: formatNiceDate(event.event_date),
    timeLabel: formatTime12(event.start_time),
    location: event.location,
    notes: event.notes,
    eventType: normalizeType(event.event_type),
    deadlineLabel: event.rsvp_deadline ? formatEventDay(event.rsvp_deadline) : '',
  };
}

// ---------- create / edit ----------

function cleanInput(input, { existing, now }) {
  const eventType = normalizeType(input && input.event_type);
  let title = String((input && input.title) || '').trim();
  const date = String((input && input.event_date) || '').trim();
  let time = String((input && input.start_time) || '').trim();
  // An extra poker night defaults to "Poker Night" at 7:30 PM when those are left blank.
  if (eventType === 'poker') {
    if (!title) title = POKER_DEFAULT_TITLE;
    if (!time) time = POKER_DEFAULT_START;
  }
  const location = String((input && input.location) || '').trim();
  const notes = String((input && input.notes) || '').trim();
  let deadline = String((input && input.rsvp_deadline) || '').trim();
  if (!title) throw httpError('Give the event a title.');
  if (title.length > 100) throw httpError('The title is too long (100 characters max).');
  if (!isIsoDate(date)) throw httpError('Pick a date for the event.');
  if (!isHHMM(time)) throw httpError('Pick a start time for the event.');
  if (!location) throw httpError('Add a venue.');
  if (location.length > 300) throw httpError('The venue is too long (300 characters max).');
  if (notes.length > 1000) throw httpError('The notes are too long (1000 characters max).');
  const today = todayISO(now);
  const dateChanged = !existing || existing.event_date !== date || existing.start_time !== time;
  if (dateChanged && phoenixDateTime(date, time).getTime() <= now.getTime()) {
    throw httpError('That date and time is already in the past.');
  }
  if (!deadline) {
    const back = addDaysISO(date, -DEFAULT_DEADLINE_DAYS_BEFORE);
    deadline = back < today ? today : back;
  }
  if (!isIsoDate(deadline)) throw httpError('Pick a valid RSVP-by date.');
  if (deadline > date) throw httpError('The RSVP-by date must be on or before the event date.');
  if ((!existing || existing.rsvp_deadline !== deadline) && deadline < today) {
    throw httpError('The RSVP-by date is already in the past.');
  }

  // Send invite: "scheduled" (on a date), "now", or "none" (leave it unsent and unscheduled).
  // When the form didn't say (older callers, or editing an event whose invite already went out),
  // keep what the event has.
  let choice = String((input && input.invite_send) || '').trim().toLowerCase();
  if (!choice && input && (input.send_invites === '1' || input.send_invites === 'on' || input.send_invites === true)) choice = 'now';
  if (!['scheduled', 'now', 'none'].includes(choice)) choice = '';
  // The form always posts invite_send_present. On the New form there is no "don't send yet"
  // option, so a missing choice means "On a date" (the default).
  if (!choice && !existing && input && input.invite_send_present) choice = 'scheduled';
  // An event whose invite already went out (including events from before scheduled sends existed)
  // keeps its invite settings; the form doesn't offer the choice for it.
  const alreadySent = !!(existing && (existing.invite_batch_sent_at || (existing.invited_at && !existing.invite_send_at)));
  let sendAt = existing ? existing.invite_send_at || null : null;
  if (alreadySent) {
    choice = '';
  } else if (choice === 'scheduled') {
    let sd = String((input && input.invite_send_date) || '').trim();
    let stime = String((input && input.invite_send_time) || '').trim();
    if (!sd) sd = addDaysISO(date, -DEFAULT_INVITE_DAYS_BEFORE);
    if (!stime) stime = DEFAULT_INVITE_TIME;
    if (!isIsoDate(sd)) throw httpError('Pick a date to send the invite.');
    if (!isHHMM(stime)) throw httpError('Pick a time to send the invite.');
    sendAt = sd + 'T' + stime;
  } else if (choice === 'now' || choice === 'none') {
    sendAt = null;
  }
  if (sendAt && !alreadySent) {
    // The chosen send date is kept when the event date moves; it is re-checked here.
    if (sendAt <= phoenixLocal(now)) {
      throw httpError('The invite send time (' + localLabel(sendAt) + ') has already passed. Pick a later time, or choose "Now".');
    }
    if (sendAt.slice(0, 10) >= deadline) {
      throw httpError(
        'The invite has to go out before the RSVP-by date (' + formatShortDate(deadline) + '). ' +
        'Pick an earlier invite date, or move the RSVP-by date later.'
      );
    }
  }
  return {
    title, event_date: date, start_time: time, location, notes, rsvp_deadline: deadline, event_type: eventType,
    invite_send: choice, invite_send_at: sendAt,
  };
}

async function createEvent(input, { sendInvites = false, inviteeIds, now = new Date() } = {}) {
  const v = cleanInput(input, { existing: null, now });
  const ts = nowIso();
  const res = await getDb().run(
    `INSERT INTO events (title, event_date, start_time, location, notes, rsvp_deadline, event_type, invite_send_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`,
    [v.title, v.event_date, v.start_time, v.location, v.notes, v.rsvp_deadline, v.event_type, v.invite_send_at, ts, ts]
  );
  const event = await getEvent(res.lastInsertRowid);
  await notify.log('event_created', { eventId: event.id, title: event.title, event_date: event.event_date });
  if (inviteeIds !== undefined && inviteeIds !== null) {
    await replaceInvitees(event.id, normalizeIds(inviteeIds));
  }
  let invites = null;
  if (sendInvites || v.invite_send === 'now') invites = await sendInvitesNow(event.id, { now });
  return { event: await getEvent(event.id), invites };
}

function describeChanges(before, after) {
  const changes = [];
  if (before.event_date !== after.event_date) {
    changes.push('Date: ' + formatEventDay(before.event_date) + ' → ' + formatEventDay(after.event_date));
  }
  if (before.start_time !== after.start_time) {
    changes.push('Time: ' + formatTime12(before.start_time) + ' → ' + formatTime12(after.start_time));
  }
  if (before.location !== after.location) {
    changes.push('Venue: ' + (before.location || 'not set') + ' → ' + after.location);
  }
  return changes;
}

async function eligiblePlayers() {
  return (await svc.listPlayers({ includeInactive: false })).filter(hasEmail);
}

function idsOf(rows) {
  return new Set((rows || []).map((r) => Number(r.player_id)));
}

async function selectedIds(eventId) {
  return idsOf(await getDb().all('SELECT player_id FROM event_invitees WHERE event_id = ?', [eventId]));
}

async function emailedIds(eventId) {
  return idsOf(await getDb().all('SELECT player_id FROM event_invites WHERE event_id = ?', [eventId]));
}

/** Players on the event's invite list: the explicit selection, or everyone eligible for legacy events. */
async function inviteeList(event) {
  const eligible = await eligiblePlayers();
  if (!Number(event.invitees_customized)) return eligible;
  const ids = await selectedIds(event.id);
  return eligible.filter((p) => ids.has(Number(p.id)));
}

/** Invitees who have actually been sent the invite. Change notices and cancellations go to these. */
async function invitedPlayers(eventId) {
  const event = await getEvent(eventId);
  if (!event) return [];
  const sent = await emailedIds(eventId);
  return (await inviteeList(event)).filter((p) => sent.has(Number(p.id)));
}

function normalizeIds(raw) {
  return svc.normalizePlayerIds(raw).map(Number);
}

async function replaceInvitees(eventId, ids) {
  const eligible = new Set((await eligiblePlayers()).map((p) => Number(p.id)));
  const wanted = new Set(ids.filter((id) => eligible.has(id)));
  const db = getDb();
  const current = await selectedIds(eventId);
  for (const id of current) {
    if (!wanted.has(id)) await db.run('DELETE FROM event_invitees WHERE event_id = ? AND player_id = ?', [eventId, id]);
  }
  const ts = nowIso();
  for (const id of wanted) {
    if (!current.has(id)) {
      await db.run(
        `INSERT INTO event_invitees (event_id, player_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT (event_id, player_id) DO NOTHING`,
        [eventId, id, ts]
      );
    }
  }
  await db.run('UPDATE events SET invitees_customized = 1, updated_at = ? WHERE id = ?', [ts, eventId]);
}

async function isInvitee(event, playerId) {
  return (await inviteeList(event)).some((p) => Number(p.id) === Number(playerId));
}

/** Add one player to the invite list (without emailing them). */
async function addInvitee(eventId, playerId, { now = new Date() } = {}) {
  const event = await getEvent(eventId);
  assertOpen(event, now);
  const player = await svc.getPlayer(playerId);
  if (!player) throw httpError('Player not found.', 404);
  if (!Number(player.active)) throw httpError(player.name + ' is not an active player.');
  if (!hasEmail(player)) throw httpError(player.name + ' has no email address.');
  if (await isInvitee(event, player.id)) throw httpError(player.name + ' is already on the invite list.');
  const current = (await inviteeList(event)).map((p) => Number(p.id));
  await replaceInvitees(event.id, current.concat([Number(player.id)]));
  return { player, event: await getEvent(event.id) };
}

/** Take one player off the invite list. Sends nothing. Their earlier RSVP is kept but not counted. */
async function removeInvitee(eventId, playerId, { now = new Date() } = {}) {
  const event = await getEvent(eventId);
  assertOpen(event, now);
  const player = await svc.getPlayer(playerId);
  if (!player) throw httpError('Player not found.', 404);
  if (!(await isInvitee(event, player.id))) throw httpError(player.name + ' is not on the invite list.');
  const wasEmailed = (await emailedIds(event.id)).has(Number(player.id));
  const keep = (await inviteeList(event)).map((p) => Number(p.id)).filter((id) => id !== Number(player.id));
  await replaceInvitees(event.id, keep);
  await getDb().run(
    'UPDATE event_rsvps SET message_notify_pending_at = NULL WHERE event_id = ? AND player_id = ?',
    [event.id, player.id]
  );
  await notify.log('event_invitee_removed', {
    eventId: event.id,
    title: event.title,
    playerId: player.id,
    playerName: player.name,
    wasEmailed,
  });
  return { player, wasEmailed, event: await getEvent(event.id) };
}

async function hasInvites(eventId) {
  const row = await getDb().get('SELECT COUNT(*) AS n FROM event_invites WHERE event_id = ?', [eventId]);
  return Number((row && (row.n != null ? row.n : row.count)) || 0) > 0;
}

async function updateEvent(id, input, { notifyChange = false, inviteeIds, now = new Date() } = {}) {
  const before = await getEvent(id);
  if (!before) throw httpError('Event not found.', 404);
  if (before.status === 'cancelled') throw httpError('This event is cancelled and can no longer be edited.');
  if (isPast(before, now)) throw httpError('This event has already happened.');
  const v = cleanInput(input, { existing: before, now });
  await getDb().run(
    `UPDATE events SET title = ?, event_date = ?, start_time = ?, location = ?, notes = ?, rsvp_deadline = ?, event_type = ?, invite_send_at = ?, updated_at = ?
     WHERE id = ?`,
    [v.title, v.event_date, v.start_time, v.location, v.notes, v.rsvp_deadline, v.event_type, v.invite_send_at, nowIso(), before.id]
  );
  if (inviteeIds !== undefined && inviteeIds !== null) {
    await replaceInvitees(before.id, normalizeIds(inviteeIds));
  }
  let event = await getEvent(before.id);
  let sentNow = null;
  if (v.invite_send === 'now' && !before.invite_batch_sent_at) {
    sentNow = await sendInvitesNow(event.id, { now });
    event = await getEvent(before.id);
  }
  const changes = describeChanges(before, event);
  let notified = null;
  if (notifyChange && changes.length && await hasInvites(event.id)) {
    notified = await sendEventUpdate(event, changes);
  }
  return { event, changes, notified, sentNow };
}

// ---------- email ----------

function recordOk(record) {
  return !!(record && (record.delivered || record.stub || record.skipped));
}

async function markInvited(eventId, playerId, now = new Date()) {
  const ts = now.toISOString();
  await getDb().run(
    `INSERT INTO event_invites (event_id, player_id, sent_at) VALUES (?, ?, ?)
     ON CONFLICT (event_id, player_id) DO UPDATE SET sent_at = excluded.sent_at`,
    [eventId, playerId, ts]
  );
}

async function sendEventInviteEmail(player, event, settings, now = new Date()) {
  const fields = await eventMailFields(event, settings);
  const built = mail.eventInvite({ ...fields, ...eventUrls(player, event) });
  const record = await notify.sendEmail({
    to: player.email,
    subject: built.subject,
    text: built.text,
    html: built.html,
    meta: { kind: 'event_invite', eventId: event.id, playerId: player.id },
  });
  if (recordOk(record)) await markInvited(event.id, player.id, now);
  return record;
}

function assertOpen(event, now) {
  if (!event) throw httpError('Event not found.', 404);
  if (event.status === 'cancelled') throw httpError('This event is cancelled.');
  if (isPast(event, now)) throw httpError('This event has already happened.');
}

/** Email the invite to every invitee who has not been sent it yet. */
async function sendEventInvites(eventId, { now = new Date() } = {}) {
  const event = await getEvent(eventId);
  assertOpen(event, now);
  const players = await inviteeList(event);
  const already = await emailedIds(event.id);
  const todo = players.filter((p) => !already.has(Number(p.id)));
  const st = await svc.getSettings();
  const records = [];
  for (const p of todo) records.push(await sendEventInviteEmail(p, event, st, now));
  if (todo.length && !event.invited_at) {
    await getDb().run('UPDATE events SET invited_at = ? WHERE id = ? AND invited_at IS NULL', [now.toISOString(), event.id]);
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('event_invite_job', { eventId: event.id, title: event.title, count: todo.length, ...delivery });
  return { count: todo.length, delivery, records };
}

/** Record that the invite has gone out to the list, so a pending scheduled send is finished. */
async function markInviteBatchSent(eventId, now = new Date()) {
  await getDb().run(
    'UPDATE events SET invite_batch_sent_at = ? WHERE id = ? AND invite_batch_sent_at IS NULL',
    [now.toISOString(), eventId]
  );
}

/** "Send now" from the event page: email the invite list and finish any scheduled send. */
async function sendInvitesNow(eventId, { now = new Date() } = {}) {
  const result = await sendEventInvites(eventId, { now });
  await markInviteBatchSent(eventId, now);
  return result;
}

async function countUninvited(eventId) {
  const event = await getEvent(eventId);
  if (!event) return 0;
  const already = await emailedIds(eventId);
  return (await inviteeList(event)).filter((p) => !already.has(Number(p.id))).length;
}

async function resendEventInvite(eventId, playerId, { now = new Date() } = {}) {
  const event = await getEvent(eventId);
  assertOpen(event, now);
  const player = await svc.getPlayer(playerId);
  if (!player) throw httpError('Player not found.', 404);
  if (!Number(player.active)) throw httpError(player.name + ' is not an active player.');
  if (!hasEmail(player)) throw httpError(player.name + ' has no email address.');
  if (!(await isInvitee(event, player.id))) throw httpError(player.name + ' is not on the invite list for this event.');
  const record = await sendEventInviteEmail(player, event, undefined, now);
  const delivery = notify.deliveryCounts([record]);
  await notify.log('event_invite_resend', {
    eventId: event.id,
    title: event.title,
    playerId: player.id,
    playerName: player.name,
    to: player.email,
    count: 1,
    ...delivery,
  });
  if (record.skipped) {
    throw Object.assign(new Error(record.skipReason || 'Invite was not sent.'), { status: 400, record, delivery });
  }
  if (!(record.delivered || record.stub)) {
    throw Object.assign(new Error(record.error || 'Could not send the invite.'), { status: 502, record, delivery });
  }
  return { ok: true, player, event, record, delivery };
}

async function sendEventUpdate(event, changes) {
  const players = await invitedPlayers(event.id);
  const st = await svc.getSettings();
  const fields = await eventMailFields(event, st);
  const records = [];
  for (const p of players) {
    const built = mail.eventUpdate({ ...fields, ...eventUrls(p, event), changes });
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'event_update', eventId: event.id, playerId: p.id },
    }));
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('event_update', { eventId: event.id, title: event.title, changes, count: players.length, ...delivery });
  return { count: players.length, delivery, records };
}

async function cancelEvent(id, { reason, cancelledBy, now = new Date() } = {}) {
  const event = await getEvent(id);
  if (!event) throw httpError('Event not found.', 404);
  if (event.status === 'cancelled') throw httpError('This event is already cancelled.');
  if (isPast(event, now)) throw httpError('This event has already happened.');
  const why = String(reason || '').trim().slice(0, 200);
  const res = await getDb().run(
    `UPDATE events SET status = 'cancelled', cancel_reason = ?, cancelled_at = ?, updated_at = ?
     WHERE id = ? AND status = 'scheduled'`,
    [why || null, nowIso(), nowIso(), event.id]
  );
  if (!Number(res.changes)) throw httpError('This event is already cancelled.');
  await getDb().run('UPDATE event_rsvps SET message_notify_pending_at = NULL WHERE event_id = ?', [event.id]);
  const cancelled = await getEvent(event.id);
  const players = await invitedPlayers(event.id);
  const fields = await eventMailFields(cancelled, await svc.getSettings());
  const built = mail.eventCancel({ ...fields, reason: why, cancelledBy: cancelledBy || '' });
  const records = [];
  for (const p of players) {
    records.push(await notify.sendEmail({
      to: p.email,
      subject: built.subject,
      text: built.text,
      html: built.html,
      meta: { kind: 'event_cancel', eventId: event.id, playerId: p.id },
    }));
  }
  const delivery = notify.deliveryCounts(records);
  await notify.log('event_cancel', {
    eventId: event.id,
    title: event.title,
    reason: why || null,
    cancelledBy: cancelledBy || null,
    count: players.length,
    ...delivery,
  });
  return { event: cancelled, count: players.length, delivery, records };
}

// ---------- RSVPs ----------

async function getEventRsvp(playerId, eventId) {
  const row = await getDb().get('SELECT * FROM event_rsvps WHERE player_id = ? AND event_id = ?', [playerId, eventId]);
  // Old "Maybe" answers (that option was removed) read as no response; the row itself is left alone.
  return row && row.status !== 'yes' && row.status !== 'no' ? { ...row, status: '' } : row;
}

async function saveEventRsvp(playerId, eventId, { status, party_size, message, message_visibility, now = new Date() } = {}) {
  const allowed = { yes: 1, no: 1 };
  if (!allowed[status]) throw httpError('Choose Yes or No');
  const event = await getEvent(eventId);
  if (!event) throw httpError('Event not found', 404);
  if (event.status !== 'scheduled') throw httpError('This event is cancelled');
  if (isPast(event, now)) throw httpError('This event has already happened');
  const player = await svc.getPlayer(playerId);
  if (!player) throw httpError('Player not found', 404);
  if (!(await isInvitee(event, playerId))) throw httpError("You're not on the invite list for this event");
  const existing = await getEventRsvp(playerId, event.id);
  let party = party_size != null
    ? Math.max(1, Number(party_size) || 1)
    : (existing && Number(existing.party_size)) || 1;
  if (status !== 'yes') party = 1;
  if (party > 12) party = 12;
  const vis = message_visibility === 'group'
    ? 'group'
    : message_visibility === 'organizer'
      ? 'organizer'
      : (existing && existing.message_visibility) || 'organizer';
  const msg = message != null ? String(message).trim() : (existing && existing.message) || '';
  const ts = nowIso();
  if (existing) {
    await getDb().run(
      `UPDATE event_rsvps SET status = ?, party_size = ?, message = ?, message_visibility = ?, updated_at = ? WHERE id = ?`,
      [status, party, msg, vis, ts, existing.id]
    );
  } else {
    await getDb().run(
      `INSERT INTO event_rsvps (event_id, player_id, status, party_size, message, message_visibility, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [event.id, playerId, status, party, msg, vis, ts, ts]
    );
  }
  const saved = await getEventRsvp(playerId, event.id);
  await queueMessageNotify({ previous: existing, saved });
  return saved;
}

function msgText(row) {
  return row && row.message ? String(row.message).trim() : '';
}

function msgVis(row) {
  return row && row.message_visibility === 'group' ? 'group' : 'organizer';
}

async function queueMessageNotify({ previous, saved }) {
  if (!saved) return;
  const msg = msgText(saved);
  const vis = msgVis(saved);
  const changed = !previous || msgText(previous) !== msg || msgVis(previous) !== vis;
  if (!changed) return;
  const pendingAt = msg && vis === 'organizer' ? nowIso() : null;
  await getDb().run('UPDATE event_rsvps SET message_notify_pending_at = ? WHERE id = ?', [pendingAt, saved.id]);
}

async function tallyForEvent(event, players) {
  const rsvps = event
    ? await getDb().all('SELECT * FROM event_rsvps WHERE event_id = ?', [event.id])
    : [];
  const byPlayer = new Map(rsvps.map((r) => [Number(r.player_id), r]));
  const list = players || await svc.listPlayers({ includeInactive: false });
  let yesPeople = 0;
  let yesPlayers = 0;
  let no = 0;
  let unanswered = 0;
  const invited = event ? await emailedIds(event.id) : new Set();
  const selected = event ? new Set((await inviteeList(event)).map((p) => Number(p.id))) : new Set();
  const notInvited = [];
  const rows = [];
  for (const p of list) {
    const r = byPlayer.get(Number(p.id));
    const wasInvited = invited.has(Number(p.id));
    if (!selected.has(Number(p.id))) {
      notInvited.push({
        player: p,
        rsvp: r || null,
        status: r && (r.status === 'yes' || r.status === 'no') ? r.status : 'unanswered',
        coming: svc.partyFor(r),
        invited: wasInvited,
      });
      continue;
    }
    if (!r || !r.status) {
      unanswered++;
      rows.push({ player: p, rsvp: null, status: 'unanswered', coming: 0, invited: wasInvited });
      continue;
    }
    if (r.status === 'yes') {
      yesPlayers++;
      yesPeople += svc.partyFor(r);
    } else if (r.status === 'no') no++;
    else {
      // Old "Maybe" rows count as no response.
      unanswered++;
      rows.push({ player: p, rsvp: r, status: 'unanswered', coming: 0, invited: wasInvited });
      continue;
    }
    rows.push({ player: p, rsvp: r, status: r.status, coming: svc.partyFor(r), invited: wasInvited });
  }
  return { yesPeople, yesPlayers, no, unanswered, rows, notInvited };
}

async function publicEventWhos(event) {
  const t = await tallyForEvent(event);
  const rows = t.rows.map((row) => ({
    name: row.player.name,
    status: row.status,
    coming: row.status === 'yes' ? row.coming : null,
    publicMessage:
      row.rsvp && row.rsvp.message && row.rsvp.message_visibility === 'group' ? row.rsvp.message : '',
  }));
  return { tally: t, rows, event };
}

// ---------- private note notification (debounced, same behavior as the game) ----------

async function sendOrganizerEventMessage({ player, event, message }) {
  const msg = String(message || '').trim();
  if (!msg) return;
  const st = await svc.getSettings();
  const emails = await svc.organizerNotifyEmails();
  const playerEmail = String((player && player.email) || '').trim();
  const replyTo = notify.looksLikeEmail(playerEmail) ? playerEmail : undefined;
  const built = mail.privateMessage({
    groupName: st.group_name,
    eventTitle: event.title,
    playerName: player.name,
    dateLabel: event.title + ' (' + whenShort(event) + ')',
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
      meta: { kind: 'event_private_message', eventId: event.id, playerId: player.id, visibility: 'organizer' },
    });
  }
  await notify.log('event_organizer_message', {
    eventId: event.id,
    title: event.title,
    playerId: player.id,
    player: player.name,
    message: msg,
    visibility: 'organizer',
    recipients: emails,
  });
}

async function runPendingEventMessageNotifyJob(now = new Date()) {
  const cutoff = new Date(now.getTime() - MESSAGE_NOTIFY_QUIET_MS).toISOString();
  const due = await getDb().all(
    `SELECT * FROM event_rsvps
     WHERE message_notify_pending_at IS NOT NULL AND message_notify_pending_at <= ?
     ORDER BY message_notify_pending_at ASC, id ASC`,
    [cutoff]
  );
  const sent = [];
  const failed = [];
  for (const row of due || []) {
    const claimed = await getDb().run(
      `UPDATE event_rsvps SET message_notify_pending_at = NULL
       WHERE id = ? AND message_notify_pending_at = ?`,
      [row.id, row.message_notify_pending_at]
    );
    if (!Number(claimed.changes)) continue;
    try {
      const current = await getDb().get('SELECT * FROM event_rsvps WHERE id = ?', [row.id]);
      if (!current || !msgText(current) || msgVis(current) !== 'organizer') continue;
      const player = await svc.getPlayer(current.player_id);
      const event = await getEvent(current.event_id);
      if (!player || !event || event.status !== 'scheduled') continue;
      await sendOrganizerEventMessage({ player, event, message: msgText(current) });
      sent.push({ rsvpId: current.id, playerId: player.id, eventId: event.id });
    } catch (err) {
      await getDb().run(
        `UPDATE event_rsvps SET message_notify_pending_at = ?
         WHERE id = ? AND message_notify_pending_at IS NULL`,
        [row.message_notify_pending_at, row.id]
      );
      failed.push({ rsvpId: row.id, error: err && err.message ? err.message : String(err) });
    }
  }
  return { ok: true, sent: sent.length, failed: failed.length, results: sent, errors: failed };
}

// ---------- automatic reminder ----------

/** Phoenix date the reminder goes out: 2 days before the event, or the day before the deadline if sooner. */
function reminderDate(event) {
  const byEvent = addDaysISO(event.event_date, -REMINDER_DAYS_BEFORE_EVENT);
  const byDeadline = event.rsvp_deadline ? addDaysISO(event.rsvp_deadline, -1) : byEvent;
  return byDeadline < byEvent ? byDeadline : byEvent;
}

function reminderAt(event) {
  return phoenixDateTime(reminderDate(event), REMINDER_TIME);
}

async function lastInviteAt(eventId) {
  const row = await getDb().get('SELECT MAX(sent_at) AS last FROM event_invites WHERE event_id = ?', [eventId]);
  return row && row.last ? new Date(row.last) : null;
}

// ---------- scheduled invite ----------

/**
 * Send invites whose scheduled time has arrived. Each event is claimed first with a conditional
 * UPDATE on invite_batch_sent_at, so it can only be sent once even if two passes overlap.
 * Recipients are the invite list as it is at that moment. Players who were already emailed
 * (for example with "Send invite early") are skipped.
 */
async function runScheduledEventInviteJob(now = new Date()) {
  const due = await getDb().all(
    `SELECT * FROM events
     WHERE status = 'scheduled' AND invite_send_at IS NOT NULL AND invite_batch_sent_at IS NULL
       AND invite_send_at <= ? AND event_date >= ?
     ORDER BY invite_send_at ASC, id ASC`,
    [phoenixLocal(now), todayISO(now)]
  );
  const results = [];
  for (const event of due || []) {
    if (now.getTime() >= eventStart(event).getTime()) continue;
    const claimed = await getDb().run(
      `UPDATE events SET invite_batch_sent_at = ?
       WHERE id = ? AND invite_batch_sent_at IS NULL AND status = 'scheduled'`,
      [now.toISOString(), event.id]
    );
    if (!Number(claimed.changes)) continue;
    try {
      const fresh = await getEvent(event.id);
      if (!fresh || fresh.status !== 'scheduled') continue; // cancelled in the meantime
      const players = await inviteeList(event);
      const already = await emailedIds(event.id);
      const todo = players.filter((p) => !already.has(Number(p.id)));
      const st = await svc.getSettings();
      const records = [];
      for (const p of todo) records.push(await sendEventInviteEmail(p, event, st, now));
      const failed = records.filter((r) => !recordOk(r)).length;
      if (failed) throw new Error(failed + ' scheduled invite email(s) failed');
      if (todo.length && !event.invited_at) {
        await getDb().run('UPDATE events SET invited_at = ? WHERE id = ? AND invited_at IS NULL', [now.toISOString(), event.id]);
      }
      const delivery = notify.deliveryCounts(records);
      await notify.log('event_invite_scheduled_job', {
        eventId: event.id, title: event.title, scheduledFor: event.invite_send_at, count: todo.length, ...delivery,
      });
      results.push({ eventId: event.id, count: todo.length, delivery });
    } catch (err) {
      // Release the claim so the next minute tries again (already-emailed players are skipped).
      await getDb().run(
        'UPDATE events SET invite_batch_sent_at = NULL WHERE id = ? AND invite_batch_sent_at = ?',
        [event.id, now.toISOString()]
      );
      console.error('[jobs] scheduled event invite failed', event.id, err);
      results.push({ eventId: event.id, count: 0, error: err && err.message ? err.message : String(err) });
    }
  }
  return { ok: true, sent: results.filter((r) => r.count > 0).length, results };
}

async function runEventReminderJob(now = new Date()) {
  const events = await getDb().all(
    `SELECT * FROM events WHERE status = 'scheduled' AND reminder_sent_at IS NULL AND event_date >= ?
     ORDER BY event_date ASC, id ASC`,
    [todayISO(now)]
  );
  const results = [];
  for (const event of events || []) {
    if (now.getTime() < reminderAt(event).getTime()) continue;
    if (now.getTime() >= eventStart(event).getTime()) continue;
    if (inviteScheduled(event)) continue; // the invite itself is still scheduled; never remind before it
    const lastInvite = await lastInviteAt(event.id);
    if (!lastInvite) continue; // nobody invited yet; check again next minute
    const claimed = await getDb().run(
      `UPDATE events SET reminder_sent_at = ? WHERE id = ? AND reminder_sent_at IS NULL AND status = 'scheduled'`,
      [nowIso(), event.id]
    );
    if (!Number(claimed.changes)) continue;
    if (lastInvite.getTime() >= reminderAt(event).getTime()) {
      // The invite itself went out after the reminder was due, so a reminder would be a duplicate.
      await notify.log('event_reminder_job', { eventId: event.id, title: event.title, count: 0, skipped: 'invited after reminder time' });
      results.push({ eventId: event.id, count: 0, skipped: true });
      continue;
    }
    const players = await invitedPlayers(event.id);
    const rsvps = await getDb().all('SELECT * FROM event_rsvps WHERE event_id = ?', [event.id]);
    const byPlayer = new Map(rsvps.map((r) => [Number(r.player_id), r]));
    const st = await svc.getSettings();
    const fields = await eventMailFields(event, st);
    const records = [];
    let count = 0;
    for (const p of players) {
      const r = byPlayer.get(Number(p.id));
      if (r && r.status === 'no') continue;
      const built = mail.eventReminder({
        ...fields,
        ...eventUrls(p, event),
        responseStatus: r && (r.status === 'yes' || r.status === 'no') ? r.status : 'unanswered',
      });
      records.push(await notify.sendEmail({
        to: p.email,
        subject: built.subject,
        text: built.text,
        html: built.html,
        meta: { kind: 'event_reminder', eventId: event.id, playerId: p.id },
      }));
      count++;
    }
    const delivery = notify.deliveryCounts(records);
    await notify.log('event_reminder_job', { eventId: event.id, title: event.title, count, ...delivery });
    results.push({ eventId: event.id, count, delivery });
  }
  return { ok: true, sent: results.filter((r) => !r.skipped).length, results };
}

/** Called from the every-minute scheduler. Never throws, so it cannot disturb the Monday game jobs. */
async function runEventJobs(now = new Date()) {
  const out = { reminders: null, messages: null, invites: null };
  try {
    out.invites = await runScheduledEventInviteJob(now);
  } catch (err) {
    console.error('[jobs] scheduled event invite failed', err);
  }
  try {
    out.reminders = await runEventReminderJob(now);
  } catch (err) {
    console.error('[jobs] event reminder failed', err);
  }
  try {
    out.messages = await runPendingEventMessageNotifyJob(now);
  } catch (err) {
    console.error('[jobs] event message notify failed', err);
  }
  return out;
}

module.exports = {
  getEvent,
  listUpcomingEvents,
  listOtherEvents,
  eventsInRange,
  isPoker,
  normalizeType,
  POKER_DEFAULT_TITLE,
  POKER_DEFAULT_START,
  createEvent,
  updateEvent,
  cancelEvent,
  sendEventInvites,
  sendInvitesNow,
  markInviteBatchSent,
  runScheduledEventInviteJob,
  inviteScheduled,
  inviteState,
  defaultInviteSendLocal,
  localLabel,
  localDayLabel,
  instantToLocal,
  inviteStatusText,
  dayLabelOfInstant,
  countUninvited,
  resendEventInvite,
  sendEventUpdate,
  hasInvites,
  eventUrls,
  eventMailFields,
  whenShort,
  reminderDate,
  reminderAt,
  getEventRsvp,
  saveEventRsvp,
  tallyForEvent,
  publicEventWhos,
  eligiblePlayers,
  inviteeList,
  isInvitee,
  addInvitee,
  removeInvitee,
  emailedIds,
  runEventReminderJob,
  runPendingEventMessageNotifyJob,
  runEventJobs,
  isPast,
};
