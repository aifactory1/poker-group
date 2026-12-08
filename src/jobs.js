'use strict';

/**
 * In-process scheduler for later deployment (e.g. Railway).
 * Jobs compare America/Phoenix wall time to Settings and send through the
 * notify layer. Disabled unless RUN_JOBS=1. Safe to invoke on demand
 * from the Settings screen. Each job is also claimed in job_runs so a
 * process restart cannot double-send for the same game.
 */

const svc = require('./services');
const events = require('./events');
const { todayISO, nowTimeHHMM, weekdayUTC } = require('./dates');

let timer = null;
let lastRunKey = {
  invite: '',
  reminder: '',
  auto_cancel: '',
  game_day_summary: '',
  skipped_monday_ping: '',
};

function mark(name, iso, hhmm) {
  lastRunKey[name] = iso + 'T' + hhmm;
}

function already(name, iso, hhmm) {
  return lastRunKey[name] === iso + 'T' + hhmm;
}

async function tick(now = new Date()) {
  const st = await svc.getSettings();
  const iso = todayISO(now);
  const hhmm = nowTimeHHMM(now);
  const dow = weekdayUTC(iso);

  const scheduled = await svc.runScheduledAnnouncementsJob(now);
  if (scheduled && scheduled.sent) {
    console.log('[jobs] scheduled announcements', 'sent=' + scheduled.sent);
  } else if (scheduled && scheduled.failed) {
    console.log('[jobs] scheduled announcements', 'failed=' + scheduled.failed);
  }

  const pendingMessages = await svc.runPendingMessageNotifyJob(now);
  if (pendingMessages && pendingMessages.sent) {
    console.log('[jobs] pending message notifications', 'sent=' + pendingMessages.sent);
  } else if (pendingMessages && pendingMessages.failed) {
    console.log('[jobs] pending message notifications', 'failed=' + pendingMessages.failed);
  }

  // Special events (quarterly dinners and the like). Separate tables and flags; never throws.
  const eventRun = await events.runEventJobs(now);
  if (eventRun.reminders && eventRun.reminders.sent) {
    console.log('[jobs] event reminders', 'sent=' + eventRun.reminders.sent);
  }
  if (eventRun.invites && eventRun.invites.sent) {
    console.log('[jobs] scheduled event invites', 'sent=' + eventRun.invites.sent);
  }
  if (eventRun.messages && eventRun.messages.sent) {
    console.log('[jobs] event message notifications', 'sent=' + eventRun.messages.sent);
  }

  if (dow === Number(st.invite_weekday) && hhmm >= st.invite_time && !already('invite', iso, st.invite_time)) {
    const result = await svc.runInviteJob(now);
    mark('invite', iso, st.invite_time);
    console.log('[jobs] invite', result.ok ? 'ok count=' + result.count : result.reason);
  }
  if (dow === Number(st.remind_weekday) && hhmm >= st.remind_time && !already('reminder', iso, st.remind_time)) {
    const result = await svc.runReminderJob(now);
    mark('reminder', iso, st.remind_time);
    console.log('[jobs] reminder', result.ok ? 'ok count=' + result.count : result.reason);
  }
  if (dow === 4 && hhmm >= '10:00' && !already('skipped_monday_ping', iso, '10:00')) {
    const result = await svc.runSkippedMondayCheckJob(now);
    mark('skipped_monday_ping', iso, '10:00');
    if (result && result.sent) console.log('[jobs] skipped-monday ping', 'ok count=' + result.count);
    else if (result && result.reason && !/not skipped/.test(result.reason)) {
      console.log('[jobs] skipped-monday ping', result.reason);
    }
  }
  if (dow === 1 && hhmm >= '09:00' && !already('game_day_summary', iso, '09:00')) {
    const result = await svc.runGameDaySummaryJob(now);
    mark('game_day_summary', iso, '09:00');
    if (result.ok) console.log('[jobs] game-day summary', 'ok count=' + result.count);
    else if (result.reason && !/not a game night/.test(result.reason)) console.log('[jobs] game-day summary', result.reason);
  }
  if (hhmm >= st.cutoff_time && !already('auto_cancel', iso, st.cutoff_time)) {
    const result = await svc.runAutoCancelJob(now);
    mark('auto_cancel', iso, st.cutoff_time);
    if (result.ok || (result.reason && !/not a game night|turned off/.test(result.reason))) {
      console.log('[jobs] auto-cancel', result);
    }
  }
}

function start(intervalMs = 60 * 1000) {
  if (timer) return;
  console.log('[jobs] in-process scheduler started (America/Phoenix)');
  timer = setInterval(async () => {
    try {
      await tick();
    } catch (err) {
      console.error('[jobs] tick failed', err);
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { start, stop, tick, lastRunKey };
