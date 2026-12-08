'use strict';

const express = require('express');
const auth = require('../auth');
const svc = require('../services');
const events = require('../events');
const { formatNiceDate, formatTime12 } = require('../dates');

const router = express.Router();

async function loadRsvpContext(req, res, next) {
  const player = await svc.getPlayerByToken(req.params.token);
  if (!player || !player.active) {
    const err = new Error('This RSVP link is not valid.');
    err.status = 404;
    return next(err);
  }
  await svc.ensureUpcomingGames(12);
  const game = await svc.nextPlayerFacingGame();
  req.player = player;
  req.game = game;
  next();
}

router.get('/rsvp/:token', loadRsvpContext, async (req, res) => {
  const choice = String(req.query.choice || '').toLowerCase();
  if (['yes', 'no', 'maybe'].includes(choice) && req.game && req.game.status !== 'cancelled') {
    await svc.saveRsvp(req.player.id, req.game.id, { status: choice });
    return res.redirect('/rsvp/' + req.params.token + '?saved=1');
  }
  const rsvp = req.game ? await svc.getRsvp(req.player.id, req.game.id) : null;
  res.render('rsvp', {
    title: 'RSVP',
    layout: 'player',
    player: req.player,
    game: req.game,
    rsvp,
    token: req.params.token,
    formatNiceDate,
    formatTime12,
    settings: await svc.getSettings(),
    location: req.game ? await svc.resolveLocation(req.game) : svc.locationFrom(null, null, []),
    venue: req.game ? await svc.effectiveVenue(req.game) : '',
    saved: req.query.saved === '1',
  });
});

function wantsJson(req) {
  const accept = String(req.get('accept') || '');
  return accept.includes('application/json');
}

router.post('/rsvp/:token', loadRsvpContext, auth.requireCsrf, async (req, res, next) => {
  try {
    if (!req.game) {
      if (wantsJson(req)) return res.status(400).json({ ok: false, error: 'There is no upcoming scheduled game to RSVP for.' });
      req.flash('error', 'There is no upcoming scheduled game to RSVP for.');
      return res.redirect('/rsvp/' + req.params.token);
    }
    const status = req.body.choice || req.body.status;
    const existing = await svc.getRsvp(req.player.id, req.game.id);
    const saved = await svc.saveRsvp(req.player.id, req.game.id, {
      status: status || (existing && existing.status),
      party_size: req.body.party_size,
      message: Object.prototype.hasOwnProperty.call(req.body, 'message') ? req.body.message : undefined,
      message_visibility: req.body.message_visibility,
    });
    if (wantsJson(req)) {
      return res.json({
        ok: true,
        rsvp: {
          status: saved.status,
          party_size: saved.party_size,
          message: saved.message || '',
          message_visibility: saved.message_visibility,
        },
      });
    }
    res.redirect('/rsvp/' + req.params.token + '?saved=1');
  } catch (err) {
    if (err.status === 400 || err.status === 404) {
      if (wantsJson(req)) return res.status(err.status).json({ ok: false, error: err.message });
      req.flash('error', err.message);
      return res.redirect('/rsvp/' + req.params.token);
    }
    next(err);
  }
});

router.get('/rsvp/:token/whos', loadRsvpContext, async (req, res) => {
  if (!req.game) {
    return res.render('whos', {
      title: "Who's playing",
      layout: 'player',
      player: req.player,
      game: null,
      view: null,
      token: req.params.token,
      formatNiceDate,
      formatTime12,
      settings: await svc.getSettings(),
      location: svc.locationFrom(null, null, []),
      venue: '',
    });
  }
  const view = await svc.publicWhosPlaying(req.game);
  res.render('whos', {
    title: "Who's playing",
    layout: 'player',
    player: req.player,
    game: req.game,
    view,
    token: req.params.token,
    formatNiceDate,
    formatTime12,
    settings: await svc.getSettings(),
    location: await svc.resolveLocation(req.game),
    venue: await svc.effectiveVenue(req.game),
  });
});

// ---- Special events (separate from the Monday game) ----

async function loadEventContext(req, res, next) {
  try {
    const player = await svc.getPlayerByToken(req.params.token);
    if (!player || !player.active) {
      const err = new Error('This RSVP link is not valid.');
      err.status = 404;
      return next(err);
    }
    const event = await events.getEvent(req.params.eventId);
    if (!event) {
      const err = new Error('That event could not be found.');
      err.status = 404;
      return next(err);
    }
    req.player = player;
    req.event = event;
    next();
  } catch (err) {
    next(err);
  }
}

function eventBase(req) {
  return '/rsvp/' + req.params.token + '/event/' + req.event.id;
}

router.get('/rsvp/:token/event/:eventId', loadEventContext, async (req, res, next) => {
  try {
    const invited = await events.isInvitee(req.event, req.player.id);
    const choice = String(req.query.choice || '').toLowerCase();
    const open = req.event.status === 'scheduled' && !events.isPast(req.event);
    if (['yes', 'no', 'maybe'].includes(choice) && open && invited) {
      await events.saveEventRsvp(req.player.id, req.event.id, { status: choice });
      return res.redirect(eventBase(req) + '?saved=1');
    }
    const rsvp = await events.getEventRsvp(req.player.id, req.event.id);
    res.render('event-rsvp', {
      title: req.event.title,
      layout: 'player',
      player: req.player,
      event: req.event,
      open,
      invited,
      past: events.isPast(req.event),
      rsvp,
      token: req.params.token,
      base: eventBase(req),
      formatNiceDate,
      formatTime12,
      saved: req.query.saved === '1',
    });
  } catch (err) {
    next(err);
  }
});

router.post('/rsvp/:token/event/:eventId', loadEventContext, auth.requireCsrf, async (req, res, next) => {
  try {
    const existing = await events.getEventRsvp(req.player.id, req.event.id);
    const status = req.body.choice || req.body.status;
    const saved = await events.saveEventRsvp(req.player.id, req.event.id, {
      status: status || (existing && existing.status),
      party_size: req.body.party_size,
      message: Object.prototype.hasOwnProperty.call(req.body, 'message') ? req.body.message : undefined,
      message_visibility: req.body.message_visibility,
    });
    if (wantsJson(req)) {
      return res.json({
        ok: true,
        rsvp: {
          status: saved.status,
          party_size: saved.party_size,
          message: saved.message || '',
          message_visibility: saved.message_visibility,
        },
      });
    }
    res.redirect(eventBase(req) + '?saved=1');
  } catch (err) {
    if (err.status === 400 || err.status === 404) {
      if (wantsJson(req)) return res.status(err.status).json({ ok: false, error: err.message });
      req.flash('error', err.message);
      return res.redirect(eventBase(req));
    }
    next(err);
  }
});

// Like the game's "Who's playing", but only once the player has answered themselves.
router.get('/rsvp/:token/event/:eventId/whos', loadEventContext, async (req, res, next) => {
  try {
    const rsvp = await events.getEventRsvp(req.player.id, req.event.id);
    const invited = await events.isInvitee(req.event, req.player.id);
    if (!invited || (!rsvp && req.event.status === 'scheduled')) {
      req.flash('info', "Answer first, then you can see who's coming.");
      return res.redirect(eventBase(req));
    }
    const view = await events.publicEventWhos(req.event);
    res.render('event-whos', {
      title: "Who's coming",
      layout: 'player',
      player: req.player,
      event: req.event,
      view,
      token: req.params.token,
      base: eventBase(req),
      formatNiceDate,
      formatTime12,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
