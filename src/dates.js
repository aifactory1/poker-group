'use strict';

const TZ = 'America/Phoenix';

function pad(n) {
  return String(n).padStart(2, '0');
}

function parseISODate(iso) {
  const parts = String(iso).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error('Invalid ISO date: ' + iso);
  }
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 12, 0, 0));
}

function isoFromUTCDate(d) {
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}

function addDaysISO(iso, n) {
  const d = parseISODate(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return isoFromUTCDate(d);
}

function weekdayUTC(iso) {
  return parseISODate(iso).getUTCDay();
}

function todayISO(now = new Date(), timeZone = TZ) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(now);
}

function nowTimeHHMM(now = new Date(), timeZone = TZ) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return fmt.format(now);
}

/** Upcoming Monday on or after iso (ISO weekday: Monday = 1). */
function upcomingMondayOnOrAfter(iso) {
  const d = parseISODate(iso);
  const day = d.getUTCDay();
  const add = (1 - day + 7) % 7;
  d.setUTCDate(d.getUTCDate() + add);
  return isoFromUTCDate(d);
}

function formatNiceDate(iso) {
  return parseISODate(iso).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

/** Short label like "Mon, Mar 22". */
function formatShortDate(iso) {
  return parseISODate(iso).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

/** "Thu Jan 15" (no comma), used in special-event subjects. */
function formatEventDay(iso) {
  return parseISODate(iso)
    .toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
    .replace(',', '');
}

function formatTime12(hhmm) {
  if (!hhmm) return '';
  const parts = String(hhmm).split(':').map(Number);
  let h = parts[0];
  const m = parts[1] || 0;
  const ampm = h >= 12 ? 'PM' : 'AM';
  let h12 = h % 12;
  if (h12 === 0) h12 = 12;
  return h12 + ':' + pad(m) + ' ' + ampm;
}

function weekdayName(n) {
  return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][n];
}

/**
 * Instant for a Phoenix wall time on a calendar date.
 * Arizona does not observe DST (UTC-7 year-round).
 */
function phoenixDateTime(isoDate, hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return new Date(isoDate + 'T' + pad(h || 0) + ':' + pad(m || 0) + ':00-07:00');
}

function phoenixNowLocal(now = new Date()) {
  return todayISO(now) + 'T' + nowTimeHHMM(now);
}

/** Parse a Phoenix wall time like "2026-11-30T09:00" into a Date (UTC-7, no DST). */
function parsePhoenixLocalDateTime(local) {
  const m = String(local || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59) return null;
  const dim = new Date(Date.UTC(year, month, 0, 12)).getUTCDate();
  if (day > dim) return null;
  const localNorm = m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5];
  const at = new Date(localNorm + ':00-07:00');
  if (Number.isNaN(at.getTime())) return null;
  return { at, local: localNorm };
}

/** "Mon, Nov 30 at 9:00 AM" from a Phoenix local "YYYY-MM-DDTHH:MM". */
function formatPhoenixDateTimeLabel(local) {
  const parsed = parsePhoenixLocalDateTime(local);
  if (!parsed) return String(local || '');
  const date = parsed.local.slice(0, 10);
  const time = parsed.local.slice(11, 16);
  return formatShortDate(date) + ' at ' + formatTime12(time);
}

function monthStartISO(year, month /* 1-12 */) {
  return year + '-' + pad(month) + '-01';
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0, 12)).getUTCDate();
}

function monthLabel(year, month) {
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric',
  });
}

module.exports = {
  TZ,
  parseISODate,
  isoFromUTCDate,
  addDaysISO,
  weekdayUTC,
  todayISO,
  nowTimeHHMM,
  upcomingMondayOnOrAfter,
  formatNiceDate,
  formatShortDate,
  formatEventDay,
  formatTime12,
  weekdayName,
  phoenixDateTime,
  phoenixNowLocal,
  parsePhoenixLocalDateTime,
  formatPhoenixDateTimeLabel,
  monthStartISO,
  daysInMonth,
  monthLabel,
  pad,
};
