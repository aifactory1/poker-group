'use strict';

const express = require('express');
const auth = require('../auth');
const svc = require('../services');
const events = require('../events');
const notify = require('../notify');
const { formatNiceDate, formatTime12, todayISO } = require('../dates');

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
    location: '',
    notes: '',
    rsvp_deadline: '',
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

router.get('/new', (req, res) => {
  res.render('admin/event-form', {
    title: 'New event',
    nav: 'events',
    mode: 'new',
    event: null,
    values: { ...formDefaults(), ...pick(req.query) },
    hasInvites: false,
    formatNiceDate,
  });
});

function pick(src) {
  const out = {};
  for (const k of ['title', 'event_date', 'start_time', 'location', 'notes', 'rsvp_deadline']) {
    if (src && src[k] != null) out[k] = String(src[k]);
  }
  return out;
}

router.post('/', async (req, res) => {
  try {
    const sendInvites = flag(req.body.send_invites);
    const { event, invites } = await events.createEvent(req.body, { sendInvites });
    req.flash(
      'ok',
      invites
        ? withDelivery('Event created. Invites sent to ' + invites.count + ' player' + (invites.count === 1 ? '' : 's') + '.', invites.delivery)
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
  res.render('admin/event-detail', {
    title: event.title,
    nav: 'events',
    event,
    tally,
    invitedCount,
    uninvited: event.status === 'scheduled' ? await events.countUninvited(event.id) : 0,
    reminderDate: events.reminderDate(event),
    past: events.isPast(event),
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
    hasInvites: await events.hasInvites(event.id),
    formatNiceDate,
  });
});

router.post('/:id', loadEvent, async (req, res) => {
  try {
    const result = await events.updateEvent(req.event.id, req.body, { notifyChange: flag(req.body.notify_change) });
    let msg = 'Event saved.';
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
    const result = await events.sendEventInvites(req.event.id);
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
