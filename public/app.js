(function () {
  'use strict';

  var LABELS = { yes: 'Yes', no: 'No' };

  function setPressed(choice) {
    var hidden = document.getElementById('rsvp-status');
    if (hidden) hidden.value = choice || '';
    var guests = document.getElementById('rsvp-guests');
    var guestField = document.getElementById('guest-field');
    ['yes', 'no'].forEach(function (c) {
      var btn = document.querySelector('[data-rsvp="' + c + '"]');
      if (!btn) return;
      var on = choice === c;
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.textContent = on ? ('✓ ' + LABELS[c]) : LABELS[c];
    });
    if (guestField) guestField.hidden = choice !== 'yes';
    // Special events only: reveal "Who's coming" once the player has answered.
    var whosWrap = document.getElementById('event-whos-wrap');
    if (whosWrap && choice) whosWrap.style.display = '';
    if (guests) {
      guests.disabled = choice !== 'yes';
      if (choice !== 'yes') guests.value = '1';
    }
  }

  function showSaved() {
    var el = document.getElementById('rsvp-saved');
    if (!el) return;
    el.textContent = 'Saved';
    el.classList.add('show');
    el.hidden = false;
    clearTimeout(showSaved._t);
    showSaved._t = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  var form = document.getElementById('rsvp-form');
  if (form) {
    var initial = (document.getElementById('rsvp-status') || {}).value || '';
    setPressed(initial || null);
    var extrasSave = document.getElementById('extras-save-wrap');
    if (extrasSave) extrasSave.hidden = true;

    var savedOnLoad = document.getElementById('rsvp-saved');
    if (savedOnLoad && savedOnLoad.classList.contains('show')) {
      showSaved();
    }

    function csrfToken() {
      var input = form.querySelector('input[name="_csrf"]');
      return input ? input.value : '';
    }

    function currentPayload(choice) {
      var body = new URLSearchParams();
      body.set('_csrf', csrfToken());
      var status = choice || (document.getElementById('rsvp-status') || {}).value || '';
      if (status) body.set('status', status);
      var guests = document.getElementById('rsvp-guests');
      if (guests && status === 'yes') body.set('party_size', guests.value || '1');
      var message = document.getElementById('rsvp-message');
      if (message) body.set('message', message.value);
      var vis = document.getElementById('rsvp-visibility');
      if (vis) body.set('message_visibility', vis.value);
      return body;
    }

    var confirmed = initial || '';

    function showFull(data) {
      var rsvp = (data && data.rsvp) || {};
      confirmed = rsvp.status || '';
      setPressed(confirmed || null);
      var guests = document.getElementById('rsvp-guests');
      if (guests) guests.value = rsvp.party_size || 1;
      var box = document.getElementById('rsvp-full');
      if (!box) { toast("This week's game is full"); return; }
      var detail = document.getElementById('rsvp-full-detail');
      if (detail) {
        detail.textContent = (data && data.detail) || '';
        detail.hidden = !(data && data.detail);
      }
      box.hidden = false;
      try { box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) {}
    }

    function fallbackSubmit() {
      var guests = document.getElementById('rsvp-guests');
      if (guests) guests.disabled = false;
      form.submit();
    }

    function saveRsvp(choice) {
      var body = currentPayload(choice);
      if (!body.get('status')) return Promise.resolve();
      return fetch(form.getAttribute('action') || location.pathname, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-CSRF-Token': csrfToken()
        },
        body: body.toString(),
        credentials: 'same-origin'
      }).then(function (res) {
        if (res.status === 409) {
          // The game is full: nothing was saved. Put the buttons back and offer the waitlist.
          return res.json().then(function (data) {
            showFull(data);
            return { ok: true, full: true };
          });
        }
        if (!res.ok) throw new Error('save failed');
        return res.json();
      }).then(function (data) {
        if (!data || !data.ok) throw new Error('save failed');
        if (data.full) return data;
        confirmed = (data.rsvp && data.rsvp.status) || confirmed;
        if (data.rsvp && data.rsvp.status) setPressed(data.rsvp.status);
        showSaved();
        return data;
      }).catch(function () {
        fallbackSubmit();
      });
    }

    document.querySelectorAll('[data-rsvp]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.preventDefault();
        var choice = btn.getAttribute('data-rsvp');
        setPressed(choice);
        saveRsvp(choice);
      });
    });

    var extrasTimer;
    function saveExtrasSoon() {
      clearTimeout(extrasTimer);
      extrasTimer = setTimeout(function () { saveRsvp(); }, 800);
    }
    function saveExtrasNow(choice) {
      clearTimeout(extrasTimer);
      return saveRsvp(choice);
    }
    var guests = document.getElementById('rsvp-guests');
    var message = document.getElementById('rsvp-message');
    var vis = document.getElementById('rsvp-visibility');
    if (guests) guests.addEventListener('change', function () { saveExtrasNow(); });
    if (vis) vis.addEventListener('change', function () { saveExtrasNow(); });
    if (message) {
      message.addEventListener('input', saveExtrasSoon);
      message.addEventListener('blur', function () { saveExtrasNow(); });
    }

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var guestsEl = document.getElementById('rsvp-guests');
      if (guestsEl) guestsEl.disabled = false;
      var status = (document.getElementById('rsvp-status') || {}).value;
      if (!status) return;
      saveExtrasNow(status);
    });
  }

  function toast(msg) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('show'); }, 2800);
  }

  var flash = document.querySelector('.flash-ok, .flash-error, .flash-info');
  if (flash) toast(flash.textContent);

  var SCROLL_KEY = 'poker-group-scroll';

  function scrollToHash() {
    if (!location.hash || location.hash.length < 2) return false;
    var el = document.getElementById(location.hash.slice(1));
    if (!el) return false;
    el.scrollIntoView({ block: 'start', behavior: 'auto', inline: 'nearest' });
    if (typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    }
    var focusable = el.querySelector('input, select, textarea, button');
    if (focusable && document.activeElement === el) {
      try { focusable.focus({ preventScroll: true }); } catch (e) { focusable.focus(); }
    }
    return true;
  }

  function restoreScroll() {
    if (scrollToHash()) {
      try { sessionStorage.removeItem(SCROLL_KEY); } catch (e) {}
      return;
    }
    var saved;
    try { saved = JSON.parse(sessionStorage.getItem(SCROLL_KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved || !saved.path || saved.path !== location.pathname) return;
    if (Date.now() - (saved.t || 0) > 60000) {
      try { sessionStorage.removeItem(SCROLL_KEY); } catch (e) {}
      return;
    }
    var y = Number(saved.y);
    if (!isFinite(y)) return;
    window.scrollTo(0, y);
    try { sessionStorage.removeItem(SCROLL_KEY); } catch (e) {}
  }

  function saveScrollForPath(pathname) {
    try {
      sessionStorage.setItem(SCROLL_KEY, JSON.stringify({
        path: pathname,
        y: window.scrollY || window.pageYOffset || 0,
        t: Date.now()
      }));
    } catch (e) {}
  }

  document.querySelectorAll('form').forEach(function (f) {
    f.addEventListener('submit', function () {
      var action = f.getAttribute('action') || location.pathname;
      var dest = location.pathname;
      try {
        dest = new URL(action, location.href).pathname;
        // Most posts redirect back to the current page (or a parent like /players).
        if (dest === location.pathname || dest.indexOf(location.pathname) === 0 || location.pathname.indexOf(dest) === 0) {
          dest = dest === location.pathname ? location.pathname : (dest.indexOf(location.pathname) === 0 ? location.pathname : dest);
        }
      } catch (e) {}
      // Prefer the current page: calendar and settings posts stay on the same path.
      if (dest.indexOf('/calendar') === 0) dest = '/calendar';
      else if (dest.indexOf('/players') === 0) dest = '/players';
      else if (dest.indexOf('/settings') === 0) dest = '/settings';
      else if (dest.indexOf('/announce') === 0) dest = '/announce';
      else if (dest.indexOf('/dashboard') === 0) dest = '/';
      else if (dest.indexOf('/rsvp/') === 0) dest = location.pathname;
      else if (dest !== location.pathname && dest !== '/login' && dest !== '/logout') {
        // keep dest
      } else {
        dest = location.pathname;
      }
      if (dest === '/login' || dest === '/logout' || dest.indexOf('/setup/') === 0) return;
      saveScrollForPath(dest);
    });
  });

  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var text = btn.getAttribute('data-copy') || '';
      var label = btn.getAttribute('data-copy-label') || btn.textContent || 'Copy';
      if (!text) return;
      function done() {
        toast('Copied');
        btn.textContent = 'Copied';
        clearTimeout(btn._t);
        btn._t = setTimeout(function () { btn.textContent = label; }, 1800);
      }
      function fallback() {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch (e) { toast(text); }
        document.body.removeChild(ta);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(fallback);
      } else {
        fallback();
      }
    });
  });

  (function setupRsvpEditor() {
    var editor = document.getElementById('rsvp-editor');
    if (!editor) return;
    var form = document.getElementById('rsvp-editor-form');
    var statusInput = document.getElementById('rsvp-editor-status');
    var partyInput = document.getElementById('rsvp-editor-party');
    var nameEl = document.getElementById('rsvp-editor-name');
    var cancelBtn = document.getElementById('rsvp-editor-cancel');
    var openBtn = null;
    var editLabels = { yes: 'Yes', no: 'No' };
    var overCapInput = document.getElementById('rsvp-editor-overcap');

    function setChoice(choice) {
      if (statusInput) statusInput.value = choice || '';
      ['yes', 'no'].forEach(function (c) {
        var btn = editor.querySelector('[data-rsvp-edit="' + c + '"]');
        if (!btn) return;
        var on = choice === c;
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        btn.textContent = on ? ('✓ ' + editLabels[c]) : editLabels[c];
      });
      if (partyInput) {
        partyInput.disabled = choice !== 'yes';
      }
    }

    function focusables() {
      return Array.prototype.slice.call(
        editor.querySelectorAll('button, [href], input, select, textarea')
      ).filter(function (el) { return !el.disabled && !el.hidden; });
    }

    function place() {
      if (!openBtn) return;
      var rect = openBtn.getBoundingClientRect();
      var margin = 8;
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      var ew = Math.min(editor.offsetWidth || 328, vw - 16);
      var eh = editor.offsetHeight;
      var left = rect.left;
      if (left + ew > vw - margin) left = vw - ew - margin;
      if (left < margin) left = margin;
      var top = rect.bottom + margin;
      if (top + eh > vh - margin && rect.top - margin - eh >= margin) {
        top = rect.top - margin - eh;
      }
      if (top + eh > vh - margin) top = Math.max(margin, vh - eh - margin);
      if (top < margin) top = margin;
      editor.style.left = left + 'px';
      editor.style.top = top + 'px';
    }

    function closeEditor() {
      if (editor.hidden) return;
      editor.hidden = true;
      if (openBtn) {
        openBtn.setAttribute('aria-expanded', 'false');
        openBtn.focus();
      }
      openBtn = null;
    }

    function openEditor(btn) {
      openBtn = btn;
      document.querySelectorAll('.rsvp-cell-btn').forEach(function (b) {
        b.setAttribute('aria-expanded', b === btn ? 'true' : 'false');
      });
      form.action = '/dashboard/rsvp/' + btn.getAttribute('data-player-id');
      if (nameEl) nameEl.textContent = btn.getAttribute('data-player-name') || 'this player';
      var status = btn.getAttribute('data-status') || '';
      var party = btn.getAttribute('data-party-size') || '1';
      if (partyInput) {
        partyInput.disabled = false;
        partyInput.value = party;
      }
      setChoice(status);
      editor.hidden = false;
      place();
      var start = editor.querySelector('[data-rsvp-edit="' + (status || 'yes') + '"]') || focusables()[0];
      if (start) start.focus();
    }

    document.querySelectorAll('.rsvp-cell-btn').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (openBtn === btn && !editor.hidden) closeEditor();
        else openEditor(btn);
      });
    });

    editor.querySelectorAll('[data-rsvp-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        setChoice(btn.getAttribute('data-rsvp-edit'));
        if (partyInput && !partyInput.disabled) partyInput.focus();
      });
    });

    if (cancelBtn) cancelBtn.addEventListener('click', closeEditor);

    form.addEventListener('submit', function (ev) {
      var status = statusInput && statusInput.value;
      if (!status) {
        ev.preventDefault();
        toast('Choose Yes or No');
        return;
      }
      if (partyInput) partyInput.disabled = false;
      // Organizer override can go past the max players, but only after an explicit "over the cap" confirm.
      if (overCapInput) overCapInput.value = '';
      var cap = Number(form.getAttribute('data-cap')) || 0;
      if (cap > 0 && status === 'yes') {
        var headcount = Number(form.getAttribute('data-headcount')) || 0;
        var had = openBtn && openBtn.getAttribute('data-status') === 'yes'
          ? (Number(openBtn.getAttribute('data-party-size')) || 1) : 0;
        var want = Math.max(1, Number(partyInput && partyInput.value) || 1);
        var after = headcount - had + want;
        if (want > had && after > cap) {
          var who = (nameEl && nameEl.textContent) || 'this player';
          var msg = 'This puts the game over the max of ' + cap + ' players (' + after + ' of ' + cap + '). Add ' + who + ' anyway?';
          if (!window.confirm(msg)) { ev.preventDefault(); return; }
          if (overCapInput) overCapInput.value = '1';
        }
      }
    });

    document.addEventListener('keydown', function (ev) {
      if (editor.hidden) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeEditor();
        return;
      }
      if (ev.key !== 'Tab') return;
      var list = focusables();
      if (!list.length) return;
      var first = list[0];
      var last = list[list.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    });

    document.addEventListener('pointerdown', function (ev) {
      if (editor.hidden) return;
      if (editor.contains(ev.target)) return;
      if (openBtn && openBtn.contains(ev.target)) return;
      closeEditor();
    });

    window.addEventListener('resize', function () {
      if (!editor.hidden) place();
    });
    window.addEventListener('scroll', function () {
      if (!editor.hidden) place();
    }, true);
  })();

  document.querySelectorAll('[data-host-select]').forEach(function (sel) {
    var wrap = document.getElementById(sel.getAttribute('data-host-custom'));
    if (!wrap) return;
    function sync() { wrap.hidden = sel.value !== 'custom'; }
    sel.addEventListener('change', sync);
    sync();
  });

  (function setupAnnounceForm() {
    var form = document.getElementById('announce-form');
    if (!form) return;
    var audience = form.querySelector('[name="audience"]');
    var pick = document.getElementById('announce-players');
    var countEl = document.getElementById('announce-count');
    var selectAll = document.getElementById('announce-select-all');
    var clearBtn = document.getElementById('announce-clear');

    function boxes() {
      return Array.prototype.slice.call(form.querySelectorAll('input[name="player_ids"]'));
    }

    function currentCount() {
      if (audience && audience.value === 'selected') {
        return boxes().filter(function (b) { return b.checked; }).length;
      }
      var opt = audience && audience.options[audience.selectedIndex];
      var n = opt && opt.getAttribute('data-count');
      return n ? Number(n) : 0;
    }

    function updateCount() {
      if (!countEl) return;
      var n = currentCount();
      countEl.innerHTML = '<strong>' + n + '</strong> recipient' + (n === 1 ? '' : 's') + '.';
    }

    function syncAudience() {
      if (pick) pick.hidden = !(audience && audience.value === 'selected');
      updateCount();
    }

    if (audience) audience.addEventListener('change', syncAudience);
    boxes().forEach(function (b) { b.addEventListener('change', updateCount); });
    if (selectAll) {
      selectAll.addEventListener('click', function () {
        boxes().forEach(function (b) { b.checked = true; });
        updateCount();
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        boxes().forEach(function (b) { b.checked = false; });
        updateCount();
      });
    }

    form.addEventListener('submit', function (ev) {
      var submitter = ev.submitter || document.activeElement;
      var raw = (submitter && submitter.getAttribute && submitter.getAttribute('formaction')) || form.getAttribute('action') || '';
      var path = raw;
      try { path = new URL(raw, location.href).pathname; } catch (e) {}
      if (path !== '/announce/send') return;
      var n = currentCount();
      if (n < 1) return;
      var msg = n === 1 ? 'Send to 1 player?' : 'Send to ' + n + ' players?';
      if (!confirm(msg)) ev.preventDefault();
    });

    var bodyField = document.getElementById('announce-body') || form.querySelector('textarea[name="body"]');
    if (bodyField) {
      function growBody() {
        bodyField.style.height = 'auto';
        bodyField.style.height = bodyField.scrollHeight + 'px';
      }
      bodyField.addEventListener('input', growBody);
      growBody();
    }

    var sendAt = document.getElementById('announce-send-at');
    if (sendAt) {
      function phoenixNowLocal() {
        var parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/Phoenix',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        }).formatToParts(new Date());
        var get = function (t) {
          var part = parts.find(function (p) { return p.type === t; });
          return part ? part.value : '';
        };
        return get('year') + '-' + get('month') + '-' + get('day') + 'T' + get('hour') + ':' + get('minute');
      }
      var nowLocal = phoenixNowLocal();
      if (nowLocal) sendAt.min = nowLocal;
    }

    syncAudience();
  })();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', restoreScroll);
  } else {
    restoreScroll();
  }
  window.addEventListener('pageshow', function (ev) {
    if (ev.persisted) restoreScroll();
  });
})();

  // Special events: type picker (Event / Extra poker night) and the Monday hint.
  (function () {
    var picker = document.getElementById('event-type-picker');
    var titleEl = document.getElementById('event-title');
    var timeEl = document.getElementById('event-time');
    var dateEl = document.getElementById('event-date');
    var hint = document.getElementById('event-monday-hint');
    if (dateEl && hint) {
      var updateHint = function () {
        var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateEl.value || '');
        var isMon = false;
        if (m) isMon = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)).getUTCDay() === 1;
        hint.hidden = !isMon;
      };
      dateEl.addEventListener('change', updateHint);
      dateEl.addEventListener('input', updateHint);
      updateHint();
    }
    if (picker && titleEl && timeEl) {
      var pokerTitle = picker.getAttribute('data-poker-title') || 'Poker Night';
      var pokerStart = picker.getAttribute('data-poker-start') || '19:30';
      var defaultStart = '18:30';
      picker.addEventListener('change', function (ev) {
        if (!ev.target || ev.target.name !== 'event_type') return;
        if (ev.target.value === 'poker') {
          if (!titleEl.value.trim()) titleEl.value = pokerTitle;
          if (!timeEl.value || timeEl.value === defaultStart) timeEl.value = pokerStart;
        } else {
          if (titleEl.value.trim() === pokerTitle) titleEl.value = '';
          if (timeEl.value === pokerStart) timeEl.value = defaultStart;
        }
      });
    }
  })();

  // Special events: "Send invite" choice (On a date / Now). Defaults to 7 days before the
  // event at 10:00 AM; if that has passed, defaults to Now with a short hint.
  (function () {
    var box = document.getElementById('invite-send-picker');
    var eventDate = document.getElementById('event-date');
    if (!box || !eventDate) return;
    var when = document.getElementById('invite-send-when');
    var sendDate = document.getElementById('invite-send-date');
    var sendTime = document.getElementById('invite-send-time');
    var hint = document.getElementById('invite-send-hint');
    var days = Number(box.getAttribute('data-default-days') || 7);
    var defaultTime = box.getAttribute('data-default-time') || '10:00';
    var radios = function () {
      return Array.prototype.slice.call(box.querySelectorAll('input[name="invite_send"]'));
    };
    var chosen = function () {
      var r = radios().filter(function (x) { return x.checked; })[0];
      return r ? r.value : '';
    };
    var phoenixNow = function () {
      // Arizona is UTC-7 all year.
      var d = new Date(Date.now() - 7 * 3600 * 1000);
      return d.toISOString().slice(0, 16);
    };
    var addDays = function (iso, n) {
      var d = new Date(iso + 'T12:00:00Z');
      d.setUTCDate(d.getUTCDate() + n);
      return d.toISOString().slice(0, 10);
    };
    var touched = !!sendDate.value; // a saved or re-displayed send date is kept as is
    var autoSwitched = false;
    var refresh = function () {
      var ev = eventDate.value;
      var valid = /^\d{4}-\d{2}-\d{2}$/.test(ev || '');
      if (valid && !touched) {
        sendDate.value = addDays(ev, -days);
        if (!sendTime.value) sendTime.value = defaultTime;
      }
      var def = valid ? addDays(ev, -days) + 'T' + (sendTime.value || defaultTime) : '';
      var defPast = !!def && def <= phoenixNow();
      if (defPast && chosen() === 'scheduled' && !touched) {
        radios().forEach(function (r) { r.checked = r.value === 'now'; });
        autoSwitched = true;
      } else if (!defPast && autoSwitched && chosen() === 'now') {
        radios().forEach(function (r) { r.checked = r.value === 'scheduled'; });
        autoSwitched = false;
      }
      when.hidden = chosen() !== 'scheduled';
      if (hint) {
        hint.textContent = defPast && chosen() === 'now'
          ? 'This event is less than ' + days + ' days away, so the invite is set to go out now.'
          : (chosen() === 'scheduled' ? 'The invite goes out on its own at this date and time to whoever is on the invite list then.' : '');
      }
    };
    sendDate.addEventListener('input', function () { touched = true; autoSwitched = false; });
    sendTime.addEventListener('input', function () { autoSwitched = false; });
    eventDate.addEventListener('change', refresh);
    eventDate.addEventListener('input', refresh);
    radios().forEach(function (r) {
      r.addEventListener('change', function () { autoSwitched = false; refresh(); });
    });
    refresh();
  })();

  // Special events: invitee checklist on the create/edit form.
  var inviteePicker = document.getElementById('invitee-picker');
  if (inviteePicker) {
    var inviteeBoxes = function () {
      return Array.prototype.slice.call(inviteePicker.querySelectorAll('input[name="invitee_ids"]'));
    };
    var inviteeCount = document.getElementById('invitee-count');
    var updateInviteeCount = function () {
      if (!inviteeCount) return;
      var all = inviteeBoxes();
      var n = all.filter(function (b) { return b.checked; }).length;
      inviteeCount.textContent = n + ' of ' + all.length + ' selected';
    };
    var allBtn = document.getElementById('invitee-select-all');
    var noneBtn = document.getElementById('invitee-select-none');
    if (allBtn) allBtn.addEventListener('click', function () {
      inviteeBoxes().forEach(function (b) { b.checked = true; });
      updateInviteeCount();
    });
    if (noneBtn) noneBtn.addEventListener('click', function () {
      inviteeBoxes().forEach(function (b) { b.checked = false; });
      updateInviteeCount();
    });
    inviteeBoxes().forEach(function (b) { b.addEventListener('change', updateInviteeCount); });
    updateInviteeCount();

    // Confirm removing someone who was already emailed the invite.
    var eventForm = document.getElementById('event-form');
    if (eventForm) {
      eventForm.addEventListener('submit', function (ev) {
        var removed = inviteeBoxes().filter(function (b) {
          return !b.checked && b.getAttribute('data-emailed') === '1';
        }).map(function (b) { return b.getAttribute('data-name'); });
        if (!removed.length) return;
        var msg = 'Already emailed the invite: ' + removed.join(', ') + '. Remove ' +
          (removed.length === 1 ? 'them' : 'these players') +
          ' from the invite list anyway? They won\'t get the reminder, change notices or a cancellation email.';
        if (!window.confirm(msg)) ev.preventDefault();
      });
    }
  }
