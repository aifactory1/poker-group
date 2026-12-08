'use strict';

const express = require('express');
const auth = require('../auth');
const svc = require('../services');
const events = require('../events');
const notify = require('../notify');
const { formatNiceDate, formatTime12, todayISO, weekdayUTC } = require('../dates');

const router = express.Router();

router.use(auth.requireAdmin);
router.use(auth.requireCsrf);

function flag(v) {
  return v === '1' || v === 'on' || v === 'true' || v === true;
}

function withDelivery(prefix, delivery) {
  const bit = notify.formatDelivery(delivery);
  return bit ? prefix + ' ' + bit + '.' : prefix;
}

async function loadEvent(req, res, next) {
  try {
    const event = await events.getEvent(req.params.id);
    if (!event) {
      const err = new Error('That event does not exist.');
      err.status = 404;
      return next(err);
    }
    req.event = event;
    next();
  } catch (err) {
    next(err);
  }
}

function formDefaults() {
  const today = todayISO();
  return {
    title: '',
    event_date: '',
    start_time: '18:30',
    event_type: 'event',
    location: '',
    notes: '',
    rsvp_deadline: '',
    invite_send: '',
    invite_send_date: '',
    invite_send_time: '10:00',
    minDate: today,
  };
}

router.get('/', async (req, res) => {
  const upcoming = await events.listUpcomingEvents();
  const rows = [];
  for (const event of upcoming) {
    rows.push({ event, tally: await events.tallyForEvent(event) });
  }
  res.render('admin/events', {
    title: 'Events',
    nav: 'events',
    rows,
    others: await events.listOtherEvents(),
    formatNiceDate,
    formatTime12,
  });
});

async function pickerFor(event, query) {
  const candidates = await events.eligiblePlayers();
  const q = query || {};
  const requery = Object.prototype.hasOwnProperty.call(q, 'invitees_present');
  let checked;
  if (requery) {
    checked = new Set(svc.normalizePlayerIds(q.invitee_ids));
  } else if (event) {
    checked = new Set((await events.inviteeList(event)).map((p) => Number(p.id)));
  } else {
    checked = new Set(candidates.map((p) => Number(p.id)));
  }
  const emailed = event ? await events.emailedIds(event.id) : new Set();
  return {
    candidates,
    checkedIds: [...checked],
    emailedIds: [...emailed],
  };
}

function isMondayISO(iso) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(iso || '')) && weekdayUTC(String(iso)) === 1;
}

// Prefill from the calendar: /events/new?event_date=2027-01-07&event_type=poker
function newFormValues(query) {
  const values = { ...formDefaults(), ...pick(query) };
  values.event_type = events.normalizeType(values.event_type);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(values.event_date || ''))) values.event_date = '';
  if (values.event_type === 'poker') {
    if (!query || query.title == null) values.title = events.POKER_DEFAULT_TITLE;
    if (!query || query.start_time == null) values.start_time = events.POKER_DEFAULT_START;
  }
  return values;
}

/** The "Send invite" choice shown on the form. */
function inviteSendForm(event, values, now = new Date()) {
  const today = todayISO(now);
  const allowNone = !!event; // on edit, an existing unsent event can be left as it is
  let mode = values.invite_send || '';
  let date = values.invite_send_date || '';
  let time = values.invite_send_time || '';
  if (event && !mode) {
    if (event.invite_send_at && !event.invite_batch_sent_at) {
      mode = 'scheduled';
      date = event.invite_send_at.slice(0, 10);
      time = event.invite_send_at.slice(11, 16);
    } else {
      mode = 'none';
    }
  }
  if (!mode) mode = 'scheduled';
  if (!time) time = '10:00';
  const sentAt = event && (event.invite_batch_sent_at || event.invited_at);
  return {
    mode,
    date,
    time,
    allowNone,
    sent: !!(event && (event.invite_batch_sent_at || (event.invited_at && !event.invite_send_at))),
    sentLabel: sentAt ? events.dayLabelOfInstant(sentAt) : '',
    today,
  };
}

router.get('/new', async (req, res) => {
  const values = newFormValues(req.query);
  res.render('admin/event-form', {
    title: 'New event',
    nav: 'events',
    mode: 'new',
    event: null,
    values,
    inviteSend: inviteSendForm(null, values),
    isMonday: isMondayISO(req.query.event_date),
    pokerDefaults: { title: events.POKER_DEFAULT_TITLE, start: events.POKER_DEFAULT_START },
    hasInvites: false,
    picker: await pickerFor(null, req.query),
    formatNiceDate,
  });
});

function pick(src) {
  const out = {};
  for (const k of ['title', 'event_date', 'start_time', 'event_type', 'location', 'notes', 'rsvp_deadline', 'invitees_present',
    'invite_send', 'invite_send_date', 'invite_send_time']) {
    if (src && src[k] != null) out[k] = String(src[k]);
  }
  if (src && src.invitee_ids != null) out.invitee_ids = [].concat(src.invitee_ids).map(String);
  return out;
}

function inviteeIdsFrom(body) {
  if (!body || !body.invitees_present) return undefined;
  return svc.normalizePlayerIds(body.invitee_ids);
}

router.post('/', async (req, res) => {
  try {
    const sendInvites = flag(req.body.send_invites);
    const { event, invites } = await events.createEvent(req.body, { sendInvites, inviteeIds: inviteeIdsFrom(req.body) });
    req.flash(
      'ok',
      invites
        ? withDelivery('Event created. Invites sent to ' + invites.count + ' player' + (invites.count === 1 ? '' : 's') + '.', invites.delivery)
        : event.invite_send_at
          ? 'Event created. The invite is scheduled for ' + events.localLabel(event.invite_send_at) + '.'
          : 'Event created. No invites sent yet.'
    );
    return res.redirect('/events/' + event.id);
  } catch (err) {
    req.flash('error', err.message);
    const qs = new URLSearchParams(pick(req.body)).toString();
    return res.redirect('/events/new' + (qs ? '?' + qs : ''));
  }
});

router.get('/:id', loadEvent, async (req, res) => {
  const event = req.event;
  const tally = await events.tallyForEvent(event);
  const invitedCount = tally.rows.filter((r) => r.invited).length;
  const addable = (tally.notInvited || []).filter((r) => String(r.player.email || '').trim());
  res.render('admin/event-detail', {
    title: event.title,
    nav: 'events',
    event,
    tally,
    invitedCount,
    uninvited: event.status === 'scheduled' ? await events.countUninvited(event.id) : 0,
    addable,
    reminderDate: events.reminderDate(event),
    past: events.isPast(event),
    inviteState: events.inviteState(event, invitedCount),
    inviteStatusText: events.inviteStatusText(event),
    formatNiceDate,
    formatTime12,
  });
});

router.get('/:id/edit', loadEvent, async (req, res) => {
  const event = req.event;
  if (event.status !== 'scheduled' || events.isPast(event)) {
    req.flash('error', 'Only upcoming events can be edited.');
    return res.redirect('/events/' + event.id);
  }
  res.render('admin/event-form', {
    title: 'Edit event',
    nav: 'events',
    mode: 'edit',
    event,
    values: { ...formDefaults(), ...event, ...pick(req.query) },
    inviteSend: inviteSendForm(event, pick(req.query)),
    inviteSentAlready: await events.hasInvites(event.id),
    isMonday: isMondayISO(event.event_date),
    pokerDefaults: { title: events.POKER_DEFAULT_TITLE, start: events.POKER_DEFAULT_START },
    hasInvites: await events.hasInvites(event.id),
    picker: await pickerFor(event, req.query),
    formatNiceDate,
  });
});

router.post('/:id', loadEvent, async (req, res) => {
  try {
    const result = await events.updateEvent(req.event.id, req.body, {
      notifyChange: flag(req.body.notify_change),
      inviteeIds: inviteeIdsFrom(req.body),
    });
    let msg = 'Event saved.';
    if (result.sentNow) {
      msg = withDelivery('Event saved. Invites sent to ' + result.sentNow.count + ' player' + (result.sentNow.count === 1 ? '' : 's') + '.', result.sentNow.delivery);
    } else if (events.inviteScheduled(result.event)) {
      msg = 'Event saved. The invite is scheduled for ' + events.localLabel(result.event.invite_send_at) + '.';
    }
    if (result.notified) {
      msg = withDelivery('Event saved. Change notice sent to ' + result.notified.count + ' player' + (result.notified.count === 1 ? '' : 's') + '.', result.notified.delivery);
    }
    req.flash('ok', msg);
    return res.redirect('/events/' + req.event.id);
  } catch (err) {
    req.flash('error', err.message);
    const qs = new URLSearchParams(pick(req.body)).toString();
    return res.redirect('/events/' + req.event.id + '/edit' + (qs ? '?' + qs : ''));
  }
});

router.post('/:id/send-invites', loadEvent, async (req, res) => {
  try {
    const result = await events.sendInvitesNow(req.event.id);
    req.flash(
      'ok',
      result.count
        ? withDelivery('Invites sent to ' + result.count + ' player' + (result.count === 1 ? '' : 's') + '.', result.delivery)
        : 'Everyone has already been invited.'
    );
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/events/' + req.event.id);
});

router.post('/:id/resend-invite/:playerId', loadEvent, async (req, res) => {
  try {
    const result = await events.resendEventInvite(req.event.id, req.params.playerId);
    req.flash('ok', 'Invite sent to ' + result.player.name + '.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/events/' + req.event.id + '#attendees');
});

router.post('/:id/invitees/add', loadEvent, async (req, res) => {
  try {
    const { player } = await events.addInvitee(req.event.id, req.body.player_id);
    if (flag(req.body.send_invite)) {
      await events.resendEventInvite(req.event.id, player.id);
      req.flash('ok', player.name + ' was added and sent the invite.');
    } else {
      req.flash('ok', player.name + ' was added to the invite list. No email sent.');
    }
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/events/' + req.event.id + '#attendees');
});

router.post('/:id/invitees/remove/:playerId', loadEvent, async (req, res) => {
  try {
    const { player } = await events.removeInvitee(req.event.id, req.params.playerId);
    req.flash('ok', player.name + ' was removed from the invite list.');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/events/' + req.event.id + '#attendees');
});

router.post('/:id/cancel', loadEvent, async (req, res) => {
  try {
    const cancelledBy = await svc.organizerDisplayName(req.admin);
    const result = await events.cancelEvent(req.event.id, { reason: req.body.reason, cancelledBy });
    req.flash('ok', withDelivery('Event cancelled. Told ' + result.count + ' player' + (result.count === 1 ? '' : 's') + '.', result.delivery));
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect('/events/' + req.event.id);
});

module.exports = router;
