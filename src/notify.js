'use strict';

/**
 * Outbound notifications. Default provider is log-only. When EMAIL_PROVIDER=resend,
 * mail is sent through Resend's REST API using Node's built-in fetch.
 *
 * Resend's free tier allows 2 requests/second. Sends are serialized through a
 * pace queue (~600ms apart) and 429/5xx responses are retried with backoff.
 */

const { getDb, nowIso } = require('./db');
const { config } = require('./config');

const RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_PACE_MS = 600;
const DEFAULT_RETRY_MS = [1200, 2500, 4000];
const MAX_RETRIES = 3;

let fetchImpl = (...args) => globalThis.fetch(...args);
let paceMs = DEFAULT_PACE_MS;
let retryDelays = DEFAULT_RETRY_MS.slice();
let paceQueue = Promise.resolve();
let lastStartAt = 0;

function setFetch(fn) {
  fetchImpl = fn || ((...args) => globalThis.fetch(...args));
}

function setPaceDelay(ms) {
  if (ms == null || ms === '') {
    paceMs = DEFAULT_PACE_MS;
    return paceMs;
  }
  const n = Number(ms);
  paceMs = Number.isFinite(n) && n >= 0 ? n : DEFAULT_PACE_MS;
  return paceMs;
}

function setRetryDelays(msList) {
  if (!Array.isArray(msList) || !msList.length) {
    retryDelays = DEFAULT_RETRY_MS.slice();
  } else {
    retryDelays = msList.map((n) => Math.max(0, Number(n) || 0));
  }
  return retryDelays.slice();
}

function resetPace() {
  paceQueue = Promise.resolve();
  lastStartAt = 0;
}

function isExampleEmail(email) {
  return /@example\.com$/i.test(String(email || '').trim());
}

function looksLikeEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function sleep(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, n));
}

function parseRetryAfter(header) {
  if (header == null || header === '') return null;
  const raw = String(header).trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.ceil(Number(raw) * 1000);
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  return null;
}

function retryDelayMs(retryIndex, retryAfterHeader) {
  const fromHeader = parseRetryAfter(retryAfterHeader);
  if (fromHeader != null) return fromHeader;
  return retryDelays[Math.min(retryIndex, retryDelays.length - 1)];
}

function isRetryable(result) {
  const status = result && result.status;
  return status === 429 || (status >= 500 && status <= 599);
}

async function withPace(fn) {
  const run = paceQueue.then(async () => {
    if (paceMs > 0 && lastStartAt) {
      const wait = paceMs - (Date.now() - lastStartAt);
      if (wait > 0) await sleep(wait);
    }
    lastStartAt = Date.now();
    return fn();
  });
  paceQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

const LOG_RETENTION_DAYS = 90;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
let lastPruneAt = 0;

function logCutoffIso(now = new Date(), days = LOG_RETENTION_DAYS) {
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  return new Date(t - days * 24 * 60 * 60 * 1000).toISOString();
}

async function pruneOldLogs({ force = false, now = new Date(), days = LOG_RETENTION_DAYS } = {}) {
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!force && lastPruneAt && t - lastPruneAt < PRUNE_EVERY_MS) {
    return { skipped: true, deleted: 0 };
  }
  const cutoff = logCutoffIso(new Date(t), days);
  const db = getDb();
  const res = await db.run('DELETE FROM job_logs WHERE created_at < ?', [cutoff]);
  lastPruneAt = t;
  return { skipped: false, deleted: Number(res.changes || 0), cutoff };
}

function resetPruneClock() {
  lastPruneAt = 0;
}

async function log(jobType, payload) {
  const db = getDb();
  const record = {
    job_type: jobType,
    at: nowIso(),
    ...payload,
  };
  const json = JSON.stringify(record, null, 2);
  const label = payload && payload.stub ? '[notify:stub]' : '[notify]';
  console.log(label, jobType, json);
  await db.run('INSERT INTO job_logs (job_type, payload, created_at) VALUES (?, ?, ?)', [
    jobType,
    json,
    nowIso(),
  ]);
  try {
    await pruneOldLogs();
  } catch (err) {
    console.error('[notify] log prune failed', err && err.message ? err.message : err);
  }
  return record;
}

function provider() {
  return config.emailProvider;
}

function fallbackHtml(text) {
  const escaped = String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>\n');
  return '<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;">' + escaped + '</div>';
}

function headerGet(res, name) {
  if (!res || !res.headers) return null;
  if (typeof res.headers.get === 'function') return res.headers.get(name);
  return res.headers[name] || res.headers[String(name).toLowerCase()] || null;
}

async function doResendFetch({ from, to, subject, text, html, replyTo }) {
  const body = {
    from,
    to: [to],
    subject,
    text: text || '',
    html: html || fallbackHtml(text),
  };
  if (replyTo) body.reply_to = replyTo;
  let res;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15000);
    res = await fetchImpl(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + config.resendApiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    clearTimeout(timer);
  } catch (err) {
    const message = err && err.name === 'AbortError' ? 'Resend request timed out.' : (err && err.message) || 'Network error talking to Resend.';
    return { ok: false, status: 0, error: message, retryable: false };
  }
  let data = null;
  const raw = await res.text();
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = { message: raw };
  }
  if (!res.ok) {
    const error =
      (data && (data.message || data.error || data.name)) ||
      ('Resend HTTP ' + res.status);
    return {
      ok: false,
      status: res.status,
      error: String(error),
      data,
      retryAfter: headerGet(res, 'retry-after'),
    };
  }
  return { ok: true, status: res.status, id: data && data.id, data };
}

async function sendViaResend({ from, to, subject, text, html, replyTo }) {
  if (!config.resendApiKey) {
    return { ok: false, status: 0, error: 'RESEND_API_KEY is not set.' };
  }
  if (!from) {
    return { ok: false, status: 0, error: 'EMAIL_FROM is not set.' };
  }
  let last = null;
  const attempts = 1 + MAX_RETRIES;
  for (let attempt = 0; attempt < attempts; attempt++) {
    last = await withPace(() => doResendFetch({ from, to, subject, text, html, replyTo }));
    if (last.ok) {
      last.attempts = attempt + 1;
      return last;
    }
    if (!isRetryable(last) || attempt === attempts - 1) {
      last.attempts = attempt + 1;
      return last;
    }
    await sleep(retryDelayMs(attempt, last.retryAfter));
  }
  last.attempts = attempts;
  return last;
}

async function sendEmail({ to, subject, text, html, meta, replyTo } = {}) {
  const originalTo = String(to || '').trim();
  const testTo = config.emailTestTo;
  const useResend = provider() === 'resend';
  let finalTo = originalTo;
  let finalSubject = String(subject || '');
  let skipped = false;
  let skipReason = null;
  let redirected = false;
  const resolvedReplyTo = looksLikeEmail(replyTo)
    ? String(replyTo).trim()
    : (config.emailReplyTo || '');

  if (testTo) {
    finalTo = testTo;
    finalSubject = '[TEST -> ' + originalTo + '] ' + finalSubject;
    redirected = true;
  } else if (isExampleEmail(originalTo)) {
    skipped = true;
    skipReason = 'Skipped @example.com address';
  } else if (!looksLikeEmail(originalTo)) {
    skipped = true;
    skipReason = 'Invalid email address';
  }

  const basePayload = {
    to: originalTo,
    deliveredTo: redirected ? finalTo : originalTo,
    subject: finalSubject,
    text: text || '',
    html: html || null,
    meta: meta || null,
    replyTo: resolvedReplyTo || null,
    provider: useResend ? 'resend' : 'log',
    redirected,
    skipped,
    skipReason,
  };

  if (skipped) {
    return await log('email', { ...basePayload, delivered: false, stub: !useResend });
  }

  if (!useResend) {
    return await log('email', { ...basePayload, delivered: false, stub: true });
  }

  const result = await sendViaResend({
    from: config.emailFrom,
    to: finalTo,
    subject: finalSubject,
    text: text || '',
    html: html || null,
    replyTo: resolvedReplyTo,
  });
  return await log('email', {
    ...basePayload,
    delivered: !!result.ok,
    stub: false,
    resendId: result.id || null,
    error: result.ok ? null : result.error,
    status: result.status,
    attempts: result.attempts || 1,
  });
}

function deliveryCounts(records) {
  const list = Array.isArray(records) ? records : [];
  let sent = 0;
  let failed = 0;
  let skipped = 0;
  for (const r of list) {
    if (r && r.skipped) skipped += 1;
    else if (r && (r.delivered || r.stub)) sent += 1;
    else failed += 1;
  }
  return { sent, failed, skipped, count: list.length };
}

function formatDelivery(counts) {
  if (!counts) return '';
  const parts = [];
  parts.push(Number(counts.sent || 0) + ' sent');
  if (counts.failed) parts.push(Number(counts.failed) + ' failed');
  if (counts.skipped) parts.push(Number(counts.skipped) + ' skipped');
  return parts.join(', ');
}

function payloadForDisplay(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (!obj || typeof obj !== 'object') return String(raw || '');
  const copy = { ...obj };
  if (copy.html) copy.html = '[html omitted]';
  return JSON.stringify(copy, null, 2);
}

function formatLogLine(row) {
  let payload = {};
  try {
    payload = row && row.payload ? JSON.parse(row.payload) : {};
  } catch {
    payload = {};
  }
  const time = (row && row.created_at) || '';
  const kind = (row && row.job_type) || 'log';
  let summary = kind;
  let failed = false;
  if (kind === 'email') {
    const who = payload.deliveredTo || payload.to || '';
    const subj = payload.subject || '';
    let status = 'logged';
    if (payload.skipped) status = 'skipped';
    else if (payload.delivered) status = 'sent';
    else if (payload.stub) status = 'logged';
    else {
      status = 'failed';
      failed = true;
    }
    summary = status;
    if (who) summary += '  ' + who;
    if (subj) summary += '  ·  ' + subj;
    if (payload.error) summary += '  —  ' + payload.error;
  } else if (payload.sent != null || payload.failed != null) {
    summary = kind + '  ' + formatDelivery(payload);
    if (payload.failed) failed = true;
  } else if (payload.count != null) {
    summary = kind + '  ' + payload.count + ' recipients';
  } else if (payload.reason) {
    summary = kind + '  ' + payload.reason;
  }
  return {
    time,
    kind,
    summary,
    failed,
    payload: payloadForDisplay(row && row.payload),
  };
}

async function sendSms({ to, text, meta }) {
  return await log('sms', {
    to,
    subject: null,
    text,
    meta: meta || null,
    delivered: false,
    stub: true,
  });
}

async function sendTestEmail(to) {
  const templates = require('./email-templates');
  let groupName = 'Poker Group';
  try {
    const st = await require('./services').getSettings();
    const name = st && st.group_name != null ? String(st.group_name).trim() : '';
    if (name) groupName = name;
  } catch {
    // Settings may be unavailable in a narrow test setup.
  }
  const built = templates.testEmail({ groupName });
  const target = String(to || config.emailTestTo || '').trim();
  if (!target) {
    return { ok: false, error: 'No address to send to.' };
  }
  const record = await sendEmail({
    to: target,
    subject: built.subject,
    text: built.text,
    html: built.html,
    meta: { kind: 'test' },
  });
  if (record.skipped) {
    return { ok: false, skipped: true, error: record.skipReason, record };
  }
  if (record.provider === 'log') {
    return {
      ok: true,
      loggedOnly: true,
      record,
      message: 'Test email logged. Set EMAIL_PROVIDER=resend to deliver.',
    };
  }
  if (!record.delivered) {
    return { ok: false, error: record.error || 'Resend did not accept the email.', record };
  }
  return { ok: true, record, message: 'Test email sent.' };
}

async function recentLogs(limit = 20) {
  const db = getDb();
  return await db.all('SELECT * FROM job_logs ORDER BY id DESC LIMIT ?', [limit]);
}

module.exports = {
  sendEmail,
  sendSms,
  sendTestEmail,
  log,
  pruneOldLogs,
  resetPruneClock,
  logCutoffIso,
  LOG_RETENTION_DAYS,
  recentLogs,
  setFetch,
  setPaceDelay,
  setRetryDelays,
  resetPace,
  parseRetryAfter,
  deliveryCounts,
  formatDelivery,
  formatLogLine,
  isExampleEmail,
  looksLikeEmail,
  RESEND_URL,
  DEFAULT_PACE_MS,
  DEFAULT_RETRY_MS,
};
