'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const session = require('express-session');
const { config, ROOT } = require('./config');
const { SqliteSessionStore } = require('./session-store');
const auth = require('./auth');
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const rsvpRoutes = require('./routes/rsvp');
const eventRoutes = require('./routes/events');

function computeAssetVersion() {
  const files = ['styles.css', 'app.js'];
  let latest = 0;
  for (const name of files) {
    try {
      const st = fs.statSync(path.join(ROOT, 'public', name));
      latest = Math.max(latest, Math.floor(st.mtimeMs));
    } catch {
      // Missing file is fine; fall through to the timestamp below.
    }
  }
  return String(latest || Date.now());
}

const ASSET_VERSION = computeAssetVersion();

function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'views'));

  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use('/static', express.static(path.join(ROOT, 'public')));

  app.use(
    session({
      name: 'poker_group.sid',
      secret: config.sessionSecret,
      resave: false,
      saveUninitialized: false,
      store: new SqliteSessionStore(),
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        // 'auto' + trust proxy: Secure on HTTPS (including a public tunnel), not on local http.
        secure: config.nodeEnv === 'production' ? true : 'auto',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
    })
  );

  app.use(async (req, res, next) => {
    const flashes = req.session.flashes || [];
    req.session.flashes = [];
    res.locals.flashes = flashes;
    res.locals.csrfToken = auth.issueCsrf(req);
    res.locals.groupName = 'Poker Group';
    res.locals.currentPath = req.path;
    res.locals.isProd = config.nodeEnv === 'production';
    res.locals.testMode = config.testMode;
    res.locals.assetVersion = ASSET_VERSION;
    res.locals.admin = null;
    res.locals.actor = null;
    res.locals.tempOrganizerBanner = null;
    try {
      const actor = await auth.actorFromSession(req);
      req.actor = actor;
      if (actor && !actor.blocked) {
        req.admin = actor.admin;
        res.locals.admin = actor.admin;
        res.locals.actor = actor;
      } else if (actor && actor.blocked) {
        req.session.adminId = null;
      }
      const svc = require('./services');
      const { formatNiceDate } = require('./dates');
      const settings = await svc.getSettings();
      const groupName = settings && settings.group_name != null ? String(settings.group_name).trim() : '';
      res.locals.groupName = groupName || 'Poker Group';
      res.locals.tempOrganizerBanner = await svc.currentTempOrganizerBanner();
      res.locals.formatNiceDate = formatNiceDate;
    } catch (err) {
      return next(err);
    }
    next();
  });

  app.use((req, res, next) => {
    req.flash = function (type, message) {
      if (!req.session.flashes) req.session.flashes = [];
      req.session.flashes.push({ type, message });
    };
    next();
  });

  app.get('/health', (req, res) => {
    res.json({ ok: true, service: 'poker-group' });
  });

  app.use(authRoutes);
  app.use(rsvpRoutes);
  app.use('/events', eventRoutes);
  app.use(adminRoutes);

  app.use((req, res) => {
    res.status(404).render('error', { title: 'Not found', status: 404, message: 'That page does not exist.' });
  });

  app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    if (req.accepts('html')) {
      return res.status(status).render('error', {
        title: status === 403 ? 'Forbidden' : 'Something went wrong',
        status,
        message: err.message || 'Unexpected error',
      });
    }
    res.status(status).json({ error: err.message || 'Unexpected error' });
  });

  return app;
}

module.exports = { createApp, computeAssetVersion, ASSET_VERSION };
