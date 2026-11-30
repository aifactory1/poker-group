'use strict';

/**
 * Outbound notifications. Default provider is log-only. When EMAIL_PROVIDER=resend,
 * mail is sent through Resend's REST API using Node's built-in fetch.
 */

const { getDb, nowIso } = require('./db');
const { config } = require('./config');

const RESEND_URL = 'https://api.resend.com/emails';

let fetchImpl = (...args) => globalThis.fetch(...args);

function setFetch(fn) {
  fetchImpl = fn || ((...args) => globalThis.fetch(...args));
}

function isExampleEmail(email) {
  return /@example\.com$/i.test(String(email || '').trim());
}

function looksLikeEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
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

async function sendViaResend({ from, to, subject, text, html, replyTo }) {
  if (!config.resendApiKey) {
    return { ok: false, status: 0, error: 'RESEND_API_KEY is not set.' };
  }
  if (!from) {
    return { ok: false, status: 0, error: 'EMAIL_FROM is not set.' };
  }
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
    return { ok: false, status: 0, error: message };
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
    return { ok: false, status: res.status, error: String(error), data };
  }
  return { ok: true, status: res.status, id: data && data.id, data };
}

async function sendEmail({ to, subject, text, html, meta }) {
  const originalTo = String(to || '').trim();
  const testTo = config.emailTestTo;
  const useResend = provider() === 'resend';
  let finalTo = originalTo;
  let finalSubject = String(subject || '');
  let skipped = false;
  let skipReason = null;
  let redirected = false;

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
    replyTo: config.emailReplyTo,
  });
  return await log('email', {
    ...basePayload,
    delivered: !!result.ok,
    stub: false,
    resendId: result.id || null,
    error: result.ok ? null : result.error,
    status: result.status,
  });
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
  const built = templates.testEmail({ groupName: 'Poker Group' });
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
  recentLogs,
  setFetch,
  isExampleEmail,
  RESEND_URL,
};
