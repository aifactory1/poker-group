'use strict';

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function textToHtml(value) {
  return escapeHtml(value).replace(/\r\n/g, '\n').replace(/\n/g, '<br>\n');
}

function isBulletLine(line) {
  return /^\s*[-*•]\s+/.test(String(line || ''));
}

function isHeadingLine(line) {
  const t = String(line || '').trim();
  if (!t || t.length > 72 || isBulletLine(t)) return false;
  if (/:$/.test(t) && !/^https?:/i.test(t)) return true;
  const letters = t.replace(/[^A-Za-z]/g, '');
  if (letters.length < 3) return false;
  const upper = letters.replace(/[^A-Z]/g, '');
  return upper.length / letters.length >= 0.8;
}

function bulletText(line) {
  return String(line || '').replace(/^\s*[-*•]\s+/, '');
}

function formatAnnouncementHtml(value) {
  const raw = String(value == null ? '' : value).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = raw.split('\n');
  const pStyle = 'margin:0 0 16px;font-size:16px;line-height:1.55;color:#1a1a1a;';
  const hStyle = 'margin:20px 0 8px;font-size:13px;line-height:1.3;font-weight:700;letter-spacing:.04em;color:#0a3d26;';
  const ulStyle = 'margin:0 0 16px;padding:0 0 0 22px;';
  const liStyle = 'margin:0 0 8px;font-size:16px;line-height:1.55;color:#1a1a1a;';
  const parts = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === '') {
      i += 1;
      continue;
    }
    if (isBulletLine(lines[i])) {
      const items = [];
      while (i < lines.length && isBulletLine(lines[i])) {
        items.push(bulletText(lines[i]));
        i += 1;
      }
      parts.push(
        '<ul style="' + ulStyle + '">' +
        items.map((item, idx) =>
          '<li style="' + liStyle + (idx === items.length - 1 ? 'margin-bottom:0;' : '') + '">' +
          escapeHtml(item) +
          '</li>'
        ).join('') +
        '</ul>'
      );
      continue;
    }
    if (isHeadingLine(lines[i])) {
      parts.push('<p style="' + hStyle + '">' + escapeHtml(lines[i].trim()) + '</p>');
      i += 1;
      continue;
    }
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !isBulletLine(lines[i]) &&
      !isHeadingLine(lines[i])
    ) {
      paraLines.push(escapeHtml(lines[i]));
      i += 1;
    }
    parts.push('<p style="' + pStyle + '">' + paraLines.join('<br>\n') + '</p>');
  }
  return parts.join('');
}

function button(href, label, bg) {
  return (
    '<a href="' + escapeHtml(href) + '"' +
    ' style="display:inline-block;margin:0 6px 8px 0;padding:12px 18px;border-radius:8px;' +
    'background:' + bg + ';color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;' +
    'line-height:1;">' + escapeHtml(label) + '</a>'
  );
}

function rsvpButtons(urls) {
  if (!urls || !urls.yesUrl) return '';
  return (
    '<p style="margin:20px 0 8px;">' +
    button(urls.yesUrl, 'Yes', '#1f8a4c') +
    button(urls.noUrl, 'No', '#c0392b') +
    '</p>'
  );
}

function rsvpTextLinks(urls) {
  if (!urls || !urls.yesUrl) return urls && urls.rsvpUrl ? 'RSVP: ' + urls.rsvpUrl + '\n' : '';
  return (
    'RSVP:\n' +
    'Yes: ' + urls.yesUrl + '\n' +
    'No: ' + urls.noUrl + '\n'
  );
}

function telHref(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  let digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = '+' + digits.slice(2);
  const n = digits.replace(/\D/g, '');
  if (n.length < 7) return '';
  if (!digits.startsWith('+') && n.length === 10) digits = '+1' + n;
  else if (!digits.startsWith('+') && n.length === 11 && n.startsWith('1')) digits = '+' + n;
  else if (!digits.startsWith('+')) digits = n;
  return 'tel:' + digits;
}

function detailsText({ dateLabel, timeLabel, venue, address, phone }) {
  let out = '';
  if (dateLabel) out += dateLabel + '\n';
  if (timeLabel) out += timeLabel + '\n';
  if (venue) out += 'Where: ' + venue + '\n';
  if (address) out += address + '\n';
  if (phone) out += 'Phone: ' + phone + '\n';
  return out;
}

function detailsHtml({ dateLabel, timeLabel, venue, address, phone }) {
  const rows = [];
  if (dateLabel) rows.push(escapeHtml(dateLabel));
  if (timeLabel) rows.push(escapeHtml(timeLabel));
  if (venue) {
    rows.push('<strong>Where: ' + escapeHtml(venue) + '</strong>');
  }
  if (address) rows.push(escapeHtml(address));
  if (phone) {
    const href = telHref(phone);
    rows.push(
      href
        ? '<a class="host-phone" href="' + escapeHtml(href) + '" style="color:#0a3d26;font-weight:600;">' + escapeHtml(phone) + '</a>'
        : escapeHtml(phone)
    );
  }
  if (!rows.length) return '';
  return (
    '<p style="margin:0 0 16px;font-size:16px;line-height:1.55;color:#1a1a1a;">' +
    rows.join('<br>\n') +
    '</p>'
  );
}

function detailsFrom(data, timeLabel) {
  return {
    dateLabel: data.dateLabel,
    timeLabel,
    venue: data.venue,
    address: data.address,
    phone: data.phone,
  };
}

function messagesText(lines) {
  if (!lines || !lines.length) return '';
  return '\nGroup messages:\n' + lines.join('\n') + '\n';
}

function messagesHtml(lines) {
  if (!lines || !lines.length) return '';
  return (
    '<p style="margin:16px 0 6px;font-weight:700;color:#1a1a1a;">Group messages</p>' +
    '<p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#1a1a1a;">' +
    lines.map((line) => textToHtml(line)).join('<br>\n') +
    '</p>'
  );
}

function wrap({ title, preheader, bodyHtml, groupName }) {
  const brand = groupName || 'Poker Group';
  const preview = preheader ? escapeHtml(preheader) : '';
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + escapeHtml(title) + '</title>' +
    '<style>a.host-phone,a.host-phone:link,a.host-phone:visited,a.host-phone:hover,a.host-phone:active,a.host-phone:focus,a.content-link,a.content-link:link,a.content-link:visited,a.content-link:hover,a.content-link:active,a.content-link:focus{color:#0a3d26 !important;font-weight:600;}</style>' +
    '</head>' +
    '<body style="margin:0;padding:0;background:#0a3d26;">' +
    (preview
      ? '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">' + preview + '</div>'
      : '') +
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#0a3d26" style="background:#0a3d26;padding:24px 12px;">' +
    '<tr><td align="center">' +
    '<table role="presentation" width="560" cellspacing="0" cellpadding="0" style="max-width:560px;width:100%;">' +
    '<tr><td style="padding:0 8px 16px;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;' +
    'font-size:20px;font-weight:700;color:#f7f1e3;letter-spacing:.02em;">' + escapeHtml(brand) + '</td></tr>' +
    '<tr><td bgcolor="#fffef8" style="background:#fffef8;border-radius:14px;padding:28px 24px;' +
    'font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1a1a1a;">' +
    bodyHtml +
    '</td></tr>' +
    '<tr><td style="padding:16px 8px 0;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;' +
    'font-size:12px;color:#c9e6d4;">America/Phoenix</td></tr>' +
    '</table></td></tr></table></body></html>'
  );
}

function heading(text) {
  return '<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#0a3d26;">' + escapeHtml(text) + '</h1>';
}

function para(text) {
  return '<p style="margin:0 0 16px;font-size:16px;line-height:1.5;color:#1a1a1a;">' + textToHtml(text) + '</p>';
}

function linkLine(href, label) {
  if (!href) return '';
  const text = label || href;
  return (
    '<p style="margin:16px 0 0;font-size:15px;">' +
    '<a class="content-link" href="' + escapeHtml(href) + '" style="color:#0a3d26;font-weight:600;">' + escapeHtml(text) + '</a>' +
    '</p>'
  );
}

function timeRange(start, end) {
  if (!start) return '';
  return end ? start + '–' + end : start;
}

// A themed Monday ("Poker & Pizza Night") is still the regular game; the title leads and the note follows.
function themeLeadText(data) {
  if (!data.themeTitle) return '';
  return data.themeTitle + '\n' + (data.themeNote ? data.themeNote + '\n' : '') + '\n';
}

function themeNoteHtml(data) {
  return data.themeNote ? para(data.themeNote) : '';
}

function invite(data) {
  const group = data.groupName || 'Poker Group';
  const themed = !!data.themeTitle;
  const subject = themed
    ? data.themeTitle + ' — ' + data.themeWhen
    : group + ' — you\'re invited for ' + data.dateLabel;
  const timeLabel = timeRange(data.startLabel, data.endLabel);
  const text =
    themeLeadText(data) +
    'You\'re invited to ' + group + '.\n\n' +
    detailsText(detailsFrom(data, timeLabel)) +
    '\n' + rsvpTextLinks(data);
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: themed ? data.themeTitle + ' — RSVP for ' + data.dateLabel : 'RSVP for ' + data.dateLabel,
    bodyHtml:
      (themed ? heading(data.themeTitle) + themeNoteHtml(data) : '') +
      heading(themed ? 'You\'re invited to ' + group : 'You\'re invited') +
      detailsHtml(detailsFrom(data, timeLabel)) +
      rsvpButtons(data),
  });
  return { subject, text, html };
}

function reminder(data) {
  const group = data.groupName || 'Poker Group';
  const themed = !!data.themeTitle;
  const subject = themed
    ? 'Reminder: ' + data.themeTitle + ' — ' + data.themeWhen
    : 'Reminder: RSVP for ' + group + ' on ' + data.dateLabel;
  const timeLabel = timeRange(data.startLabel, data.endLabel);
  const text =
    themeLeadText(data) +
    'We have not heard from you yet.\n\n' +
    detailsText(detailsFrom(data, timeLabel)) +
    messagesText(data.publicMessages) +
    '\n' + rsvpTextLinks(data);
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: themed ? data.themeTitle + ' — please RSVP for ' + data.dateLabel : 'Please RSVP for ' + data.dateLabel,
    bodyHtml:
      (themed ? heading(data.themeTitle) + themeNoteHtml(data) : '') +
      heading('A reminder to RSVP') +
      detailsHtml(detailsFrom(data, timeLabel)) +
      messagesHtml(data.publicMessages) +
      rsvpButtons(data),
  });
  return { subject, text, html };
}

function gameDaySummary(data) {
  const group = data.groupName || 'Poker Group';
  const themed = !!data.themeTitle;
  const subject = themed ? data.themeTitle + ' — today, ' + data.themeWhen : group + ' — today, ' + data.dateLabel;
  const timeLabel = timeRange(data.startLabel, data.endLabel);
  const coming = data.coming || [];
  const confirmed =
    'Confirmed: ' +
    (data.yesPeople != null ? data.yesPeople : coming.length) +
    (data.minimum != null ? ' (need ' + data.minimum + ')' : '');
  const whoText = coming.length ? '\nWho\'s in:\n' + coming.join('\n') + '\n' : '';
  const text =
    themeLeadText(data) +
    detailsText(detailsFrom(data, timeLabel)) +
    confirmed + '\n' +
    whoText +
    messagesText(data.publicMessages) +
    (data.whosUrl ? '\nWho\'s playing: ' + data.whosUrl + '\n' : data.rsvpUrl ? '\nRSVP: ' + data.rsvpUrl + '\n' : '');
  const whoHtml = coming.length
    ? '<p style="margin:0 0 6px;font-weight:700;color:#1a1a1a;">Who\'s in</p>' +
      '<p style="margin:0 0 16px;font-size:16px;line-height:1.5;color:#1a1a1a;">' +
      coming.map(escapeHtml).join('<br>\n') +
      '</p>'
    : '';
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: confirmed,
    bodyHtml:
      (themed ? heading(data.themeTitle) + themeNoteHtml(data) : '') +
      heading('Today\'s game') +
      detailsHtml(detailsFrom(data, timeLabel)) +
      para(confirmed) +
      whoHtml +
      messagesHtml(data.publicMessages) +
      linkLine(data.whosUrl || data.rsvpUrl, data.whosUrl ? 'Who\'s playing' : 'RSVP'),
  });
  return { subject, text, html };
}

function autoCancel(data) {
  const group = data.groupName || 'Poker Group';
  const subject = group + ' — game cancelled for ' + data.dateLabel;
  const text =
    'Tonight\'s game is cancelled because fewer than ' +
    data.minimum +
    ' people confirmed (including guests) by ' +
    data.cutoffLabel +
    '. Confirmed: ' +
    data.yesPeople +
    '.\n';
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: 'Tonight\'s game is cancelled',
    bodyHtml: heading('Game cancelled') + para(text.trim()),
  });
  return { subject, text, html };
}

function cancel(data) {
  const group = data.groupName || 'Poker Group';
  const subject = group + ' — game cancelled for ' + data.dateLabel;
  const lines =
    'The ' + data.dateLabel + ' game has been cancelled.\n' +
    (data.reason ? 'Reason: ' + data.reason + '\n' : '') +
    (data.cancelledBy ? 'Cancelled by ' + data.cancelledBy + '.\n' : '');
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: 'The ' + data.dateLabel + ' game has been cancelled',
    bodyHtml: heading('Game cancelled') + para(lines.trim()),
  });
  return { subject, text: lines, html };
}

function reinstate(data) {
  const group = data.groupName || 'Poker Group';
  const subject = group + ' — game is on for ' + data.dateLabel;
  const timeLabel = timeRange(data.startLabel, data.endLabel);
  const text =
    'The ' + data.dateLabel + ' game is on again.\n\n' +
    detailsText(detailsFrom(data, timeLabel)) +
    '\n' + rsvpTextLinks(data);
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: 'The ' + data.dateLabel + ' game is on again',
    bodyHtml:
      heading('Game is on') +
      detailsHtml(detailsFrom(data, timeLabel)) +
      rsvpButtons(data),
  });
  return { subject, text, html };
}

function announcement(data) {
  const group = data.groupName || 'Poker Group';
  const subject = data.subject || group + ' update';
  const timeLabel = timeRange(data.startLabel, data.endLabel);
  const gameLine = data.dateLabel
    ? detailsText(detailsFrom(data, timeLabel)) + '\n'
    : '';
  const text = gameLine + String(data.body || '') + (data.body && !String(data.body).endsWith('\n') ? '\n' : '');
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: String(data.body || subject).replace(/\s+/g, ' ').slice(0, 90),
    bodyHtml:
      heading(subject) +
      (data.dateLabel ? detailsHtml(detailsFrom(data, timeLabel)) : '') +
      formatAnnouncementHtml(data.body || ''),
  });
  return { subject, text, html };
}

function privateMessage(data) {
  const group = data.groupName || 'Poker Group';
  const subject = data.eventTitle
    ? data.eventTitle + ' — message from ' + data.playerName
    : group + ' — message from ' + data.playerName;
  const replyHint = data.canReply
    ? 'Reply to this email to answer ' + data.playerName + ' directly.'
    : '';
  const text =
    data.playerName +
    ' sent a private message about ' +
    data.dateLabel +
    ':\n\n' +
    data.message +
    '\n' +
    (replyHint ? '\n' + replyHint + '\n' : '');
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: 'Private message from ' + data.playerName,
    bodyHtml:
      heading('Message from ' + data.playerName) +
      para('About ' + data.dateLabel + '.') +
      '<blockquote style="margin:0 0 16px;padding:12px 16px;border-left:3px solid #0f5c38;background:#f4f0e6;' +
      'font-size:16px;line-height:1.5;color:#1a1a1a;">' + textToHtml(data.message) + '</blockquote>' +
      (replyHint ? para(replyHint) : ''),
  });
  return { subject, text, html };
}

function testEmail(data) {
  const group = data.groupName || 'Poker Group';
  const subject = group + ' — test email';
  const text = 'This is a test from ' + group + '. If you received this, email is working.\n';
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: 'Email is working',
    bodyHtml: heading('Test email') + para('This is a test from ' + group + '. If you received this, email is working.'),
  });
  return { subject, text, html };
}


function skippedMondayPing(data) {
  const group = data.groupName || 'Poker Group';
  const dateLabel = data.shortDateLabel || data.dateLabel || '';
  const reason = data.reason || 'skipped';
  const subject = group + ' — No game scheduled for ' + dateLabel + ' (' + reason + ')';
  const text =
    dateLabel + ' is currently skipped (' + reason + ').\n\n' +
    'No Friday invite will go out unless you change this.\n\n' +
    'Send "No game this Monday" announcement:\n' + (data.announceUrl || '') + '\n\n' +
    'Play anyway (open on Calendar):\n' + (data.calendarUrl || '') + '\n';
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: 'No game scheduled for ' + dateLabel,
    bodyHtml:
      heading('No game scheduled') +
      para(dateLabel + ' is currently skipped (' + reason + '). No Friday invite will go out unless you change this.') +
      '<p style="margin:20px 0 8px;">' +
      button(data.announceUrl, 'Send "No game this Monday" announcement', '#0f5c38') +
      button(data.calendarUrl, 'Play anyway (open on Calendar)', '#1a237e') +
      '</p>',
  });
  return { subject, text, html };
}

// ---- Special events (one-off get-togethers, never the Monday game) ----

const EVENT_TAG = 'Special event — this is separate from the Monday game.';
const POKER_TAG = 'Extra poker night — in addition to our regular Monday game.';

function eventTag(data) {
  return data && data.eventType === 'poker' ? POKER_TAG : EVENT_TAG;
}

function eventLabel(data) {
  return data && data.eventType === 'poker' ? 'Extra poker night' : 'Special event';
}

function eventSubject(data) {
  return data.title + ': ' + data.whenShort;
}

function eventDetailsText(data) {
  let out = data.dateLabel + '\n' + data.timeLabel + '\n';
  if (data.location) out += 'Venue: ' + data.location + '\n';
  if (data.notes) out += '\n' + data.notes + '\n';
  if (data.deadlineLabel) out += '\nPlease RSVP by ' + data.deadlineLabel + '.\n';
  return out;
}

function eventDetailsHtml(data) {
  const rows = [escapeHtml(data.dateLabel), escapeHtml(data.timeLabel)];
  if (data.location) rows.push('<strong>Venue: ' + escapeHtml(data.location) + '</strong>');
  return (
    '<p style="margin:0 0 16px;font-size:16px;line-height:1.55;color:#1a1a1a;">' + rows.join('<br>\n') + '</p>' +
    (data.notes
      ? '<p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#1a1a1a;">' + textToHtml(data.notes) + '</p>'
      : '') +
    (data.deadlineLabel
      ? '<p style="margin:0 0 8px;font-size:14px;color:#555;">Please RSVP by ' + escapeHtml(data.deadlineLabel) + '.</p>'
      : '')
  );
}

function eventTagHtml(data) {
  return '<p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8a6a00;">' +
    escapeHtml(eventLabel(data)) + '</p>';
}

function eventInvite(data) {
  const group = data.groupName || 'Poker Group';
  const subject = eventSubject(data) + ' — can you make it?';
  const text =
    'You\'re invited: ' + data.title + '\n' + eventTag(data) + '\n\n' +
    eventDetailsText(data) + '\n' + rsvpTextLinks(data);
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: eventLabel(data) + ': ' + data.title + ' on ' + data.dateLabel + '. Tap Yes or No.',
    bodyHtml:
      eventTagHtml(data) +
      heading(data.title) +
      eventDetailsHtml(data) +
      rsvpButtons(data) +
      '<p style="margin:12px 0 0;font-size:13px;color:#777;">' + escapeHtml(eventTag(data)) + '</p>',
  });
  return { subject, text, html };
}

function eventReminder(data) {
  const group = data.groupName || 'Poker Group';
  const subject = 'Reminder: ' + eventSubject(data);
  let lead;
  if (data.responseStatus === 'yes') lead = 'You\'re down as a Yes. Still good? Tap a button to change your answer.';
  else lead = 'We haven\'t heard from you yet. Can you make it?';
  const text =
    'Reminder: ' + data.title + '\n' + eventTag(data) + '\n\n' + lead + '\n\n' +
    eventDetailsText(data) + '\n' + rsvpTextLinks(data);
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: lead,
    bodyHtml:
      eventTagHtml(data) +
      heading('Reminder: ' + data.title) +
      para(lead) +
      eventDetailsHtml(data) +
      rsvpButtons(data) +
      '<p style="margin:12px 0 0;font-size:13px;color:#777;">' + escapeHtml(eventTag(data)) + '</p>',
  });
  return { subject, text, html };
}

function eventCancel(data) {
  const group = data.groupName || 'Poker Group';
  const subject = 'Cancelled: ' + eventSubject(data);
  const lines =
    data.title + ' on ' + data.dateLabel + ' has been cancelled.\n' +
    (data.reason ? 'Reason: ' + data.reason + '\n' : '') +
    (data.cancelledBy ? 'Cancelled by ' + data.cancelledBy + '.\n' : '') +
    '\n' + eventTag(data) + '\n';
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: data.title + ' on ' + data.dateLabel + ' has been cancelled',
    bodyHtml: eventTagHtml(data) + heading('Cancelled: ' + data.title) + para(lines.trim()),
  });
  return { subject, text: lines, html };
}

function eventUpdate(data) {
  const group = data.groupName || 'Poker Group';
  const subject = 'Updated: ' + eventSubject(data) + ' — details changed';
  const changes = (data.changes || []).map((c) => '• ' + c).join('\n');
  const text =
    data.title + ' has changed.\n' + eventTag(data) + '\n\n' +
    (changes ? 'What changed:\n' + changes + '\n\n' : '') +
    'Now:\n' + eventDetailsText(data) + '\nPlease check your RSVP still works for you:\n' + rsvpTextLinks(data);
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: data.title + ' has changed. Now ' + data.dateLabel + ', ' + data.timeLabel,
    bodyHtml:
      eventTagHtml(data) +
      heading('Updated: ' + data.title) +
      (changes ? para('What changed:\n' + changes) : '') +
      eventDetailsHtml(data) +
      para('Please check your RSVP still works for you.') +
      rsvpButtons(data) +
      '<p style="margin:12px 0 0;font-size:13px;color:#777;">' + escapeHtml(eventTag(data)) + '</p>',
  });
  return { subject, text, html };
}

// "This week's game is full": sent once, to players who haven't answered. Links to the RSVP page, which offers the waitlist.
function gameFull(data) {
  const group = data.groupName || 'Poker Group';
  const themed = !!data.themeTitle;
  const subject = themed
    ? 'This week\'s game is full — ' + data.themeTitle
    : 'This week\'s game is full — ' + group + ' on ' + data.dateLabel;
  const timeLabel = timeRange(data.startLabel, data.endLabel);
  const lead = data.maxPlayers
    ? 'All ' + data.maxPlayers + ' spots are taken.'
    : 'Every spot is taken.';
  const ask = 'Want a seat if someone drops out? Join the waitlist and we\'ll email you the moment a spot opens.';
  const text =
    themeLeadText(data) +
    'This week\'s game is full.\n' + lead + '\n\n' +
    detailsText(detailsFrom(data, timeLabel)) +
    '\n' + ask + '\n' +
    'Join the waitlist: ' + data.rsvpUrl + '\n';
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: lead + ' Join the waitlist in case a spot opens.',
    bodyHtml:
      (themed ? heading(data.themeTitle) + themeNoteHtml(data) : '') +
      heading('This week\'s game is full') +
      para(lead) +
      detailsHtml(detailsFrom(data, timeLabel)) +
      para(ask) +
      '<p style="margin:20px 0 8px;">' + button(data.rsvpUrl, 'Join the waitlist', '#0a3d26') + '</p>',
  });
  return { subject, text, html };
}

// "A spot opened — first to click gets it": sent to the waitlist when room appears.
function spotOpened(data) {
  const group = data.groupName || 'Poker Group';
  const themed = !!data.themeTitle;
  const subject = 'A spot opened — ' + (themed ? data.themeTitle + ' on ' + data.dateLabel : group + ' on ' + data.dateLabel);
  const timeLabel = timeRange(data.startLabel, data.endLabel);
  const lead = 'A spot opened — first to click gets it.';
  const text =
    themeLeadText(data) +
    lead + '\n\n' +
    detailsText(detailsFrom(data, timeLabel)) +
    '\nTap here and choose Yes to grab it: ' + data.rsvpUrl + '\n';
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: lead,
    bodyHtml:
      (themed ? heading(data.themeTitle) + themeNoteHtml(data) : '') +
      heading('A spot opened') +
      para('First to click gets it.') +
      detailsHtml(detailsFrom(data, timeLabel)) +
      '<p style="margin:20px 0 8px;">' + button(data.rsvpUrl, 'Grab the spot', '#1f8a4c') + '</p>',
  });
  return { subject, text, html };
}

// Optional "Send update to players" after a theme is added to a game whose invite already went out.
function themeUpdate(data) {
  const group = data.groupName || 'Poker Group';
  const subject = 'Update: ' + data.themeTitle + ' — ' + data.themeWhen;
  const timeLabel = timeRange(data.startLabel, data.endLabel);
  const text =
    themeLeadText(data) +
    'This Monday\'s game now has a theme. It\'s still the regular game.\n\n' +
    detailsText(detailsFrom(data, timeLabel)) +
    '\n' + rsvpTextLinks(data);
  const html = wrap({
    groupName: group,
    title: subject,
    preheader: data.themeTitle + ' — ' + data.dateLabel,
    bodyHtml:
      heading(data.themeTitle) +
      themeNoteHtml(data) +
      para('This Monday\'s game now has a theme. It\'s still the regular game.') +
      detailsHtml(detailsFrom(data, timeLabel)) +
      rsvpButtons(data),
  });
  return { subject, text, html };
}

module.exports = {
  gameFull,
  spotOpened,
  themeUpdate,
  eventInvite,
  eventReminder,
  eventCancel,
  eventUpdate,
  escapeHtml,
  formatAnnouncementHtml,
  invite,
  reminder,
  gameDaySummary,
  autoCancel,
  cancel,
  reinstate,
  announcement,
  privateMessage,
  testEmail,
  skippedMondayPing,
};
