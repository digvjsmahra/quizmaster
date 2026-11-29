(function () {
  'use strict';

  // The template's inline guard already surfaced the failure; bail out
  // instead of throwing ReferenceError on the io() call below.
  if (typeof io === 'undefined') return;

  const socket = io();

  let playerId = null;
  let currentPhase = null;
  let activePlayers = [];  // [{player_id, name}] — all connected players
  let currentQueue = [];   // [{player_id, name, delta_ms}]
  let pendingName = null;  // name used for the in-flight join/rejoin, saved on accept
  let rejoinAttempted = false;

  // ---- Rejoin persistence — lets any reconnect (reload, screen-lock,
  // tab-switch) silently resume this device's identity instead of forcing
  // the player through name-entry again. See templates/player.html's inline
  // head script for the matching anti-flash check. ----
  function storageKey() { return `qb_rejoin_${JOIN_CODE}`; }
  function saveRejoinInfo(token, name) {
    try { localStorage.setItem(storageKey(), JSON.stringify({ token, name })); } catch (e) { /* private mode, quota, etc. */ }
  }
  function loadRejoinInfo() {
    try {
      const raw = localStorage.getItem(storageKey());
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function clearRejoinInfo() {
    try { localStorage.removeItem(storageKey()); } catch (e) { /* ignore */ }
  }

  const views = {
    join: document.getElementById('view-join'),
    waiting: document.getElementById('view-waiting'),
    buzzer: document.getElementById('view-buzzer'),
  };

  function showView(name) {
    Object.values(views).forEach(v => v.classList.add('hidden'));
    views[name].classList.remove('hidden');
  }

  function fmtDelta(ms) {
    if (ms == null || isNaN(ms)) return '';
    if (ms < 1000) return `+${ms} ms`;
    return `+${(ms / 1000).toFixed(1)} s`;
  }

  function esc(str) {
    return String(str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function renderSections() {
    const buzzedSection = document.getElementById('section-buzzed');
    const othersSection = document.getElementById('section-others');
    const listEl = document.getElementById('player-queue-list');
    const othersEl = document.getElementById('others-names');

    if (currentQueue.length > 0) {
      listEl.innerHTML = currentQueue.map((e, i) => {
        const badge = i === 0
          ? `<span class="buzz-delta first">⚡ First</span>`
          : `<span class="buzz-delta">${fmtDelta(e.delta_ms)}</span>`;
        const cls = e.player_id === playerId ? ' class="buzz-me"' : '';
        return `<li${cls}>${i + 1}. ${esc(e.name)} ${badge}</li>`;
      }).join('');
      buzzedSection.classList.remove('hidden');
    } else {
      listEl.innerHTML = '';
      buzzedSection.classList.add('hidden');
    }

    const buzzedIds = new Set(currentQueue.map(e => e.player_id));
    const others = activePlayers.filter(p => !buzzedIds.has(p.player_id));
    if (others.length > 0) {
      othersEl.innerHTML = others.map(p => `<span class="roster-chip">${esc(p.name)}</span>`).join('');
      othersSection.classList.remove('hidden');
    } else {
      othersEl.innerHTML = '';
      othersSection.classList.add('hidden');
    }
  }

  // ---- Rejoin (saved identity) → URL param auto-join → manual name entry ----

  socket.on('connect', () => {
    const saved = loadRejoinInfo();
    if (saved && saved.token) {
      rejoinAttempted = true;
      pendingName = saved.name;
      socket.emit('player:rejoin', { room_id: JOIN_CODE, token: saved.token });
      return;
    }
    rejoinAttempted = false;

    const urlName = new URLSearchParams(window.location.search).get('name');
    if (urlName) {
      pendingName = urlName;
      const nameInput = document.getElementById('name-input');
      nameInput.value = urlName;
      nameInput.disabled = true;
      document.getElementById('join-btn').disabled = true;
      socket.emit('player:join', { name: urlName, room_id: JOIN_CODE });
    } else {
      document.getElementById('name-input').focus();
    }
  });

  // ---- Socket events ----

  socket.on('player:accepted', ({ player_id, phase, rejoin_token }) => {
    playerId = player_id;
    currentPhase = phase;
    if (rejoin_token) saveRejoinInfo(rejoin_token, pendingName);
    document.getElementById('reconnecting-label').classList.add('hidden');
    if (phase === 'lobby') {
      showView('waiting');
    } else {
      document.getElementById('buzz-btn').disabled = false;
      showView('buzzer');
    }
  });

  // A dropped connection leaves the buzzer visually untouched otherwise —
  // nothing stops a tap from racing the reconnect. socket.io buffers any
  // emit made while disconnected and flushes it the instant the transport
  // reconnects, *before* the 'connect' handler above gets to re-send
  // player:rejoin — so a buffered player:buzz can reach the server before
  // it has re-registered this connection's identity, and gets silently
  // dropped. Disabling the button here means a tap during that window
  // never fires a click at all, so nothing gets queued to race in the
  // first place. Cleared in player:accepted once the reconnect's handshake
  // actually completes.
  socket.on('disconnect', () => {
    if (currentPhase !== 'live') return;
    document.getElementById('buzz-btn').disabled = true;
    document.getElementById('frozen-label').classList.add('hidden');
    document.getElementById('reconnecting-label').classList.remove('hidden');
  });

  socket.on('player:removed', () => {
    // Host removed this player from the lobby (e.g. a typo'd duplicate) —
    // drop the saved identity and land on a normal, working join form
    // rather than a dead-end, so they can immediately rejoin correctly.
    clearRejoinInfo();
    document.documentElement.classList.remove('qb-resuming');
    playerId = null;
    const nameInput = document.getElementById('name-input');
    nameInput.value = '';
    nameInput.disabled = false;
    document.getElementById('join-btn').disabled = false;
    const err = document.getElementById('join-error');
    err.textContent = 'You were removed from the room by the host. Enter your name to rejoin.';
    err.classList.remove('hidden');
    showView('join');
  });

  socket.on('player:rejected', ({ reason }) => {
    if (rejoinAttempted) {
      // A saved identity turned out to be invalid (expired, wrong room,
      // different device) — drop back to a normal, working join instead
      // of leaving the player stuck on the pre-hidden join view.
      clearRejoinInfo();
      document.documentElement.classList.remove('qb-resuming');
      rejoinAttempted = false;
    }
    const nameInput = document.getElementById('name-input');
    nameInput.disabled = false;
    document.getElementById('join-btn').disabled = false;
    const err = document.getElementById('join-error');
    err.textContent = reason;
    err.classList.remove('hidden');
  });

  socket.on('state:phase', ({ phase }) => {
    currentPhase = phase;
    if (phase === 'live' && !views.waiting.classList.contains('hidden')) {
      document.getElementById('buzz-btn').disabled = false;
      showView('buzzer');
    }
  });

  socket.on('state:queue', ({ queue, locked }) => {
    if (!playerId) return;
    currentQueue = queue;
    const inQueue = queue.some(e => e.player_id === playerId);
    const buzzBtn = document.getElementById('buzz-btn');
    const frozenLabel = document.getElementById('frozen-label');
    buzzBtn.disabled = inQueue || !!locked;
    frozenLabel.classList.toggle('hidden', !locked || inQueue);
    if (currentPhase === 'live') {
      renderSections();
      showView('buzzer');
    }
  });

  socket.on('state:players', ({ players }) => {
    activePlayers = players || [];
    if (currentPhase === 'live') renderSections();
  });

  // ---- UI handlers ----

  document.getElementById('join-btn').addEventListener('click', () => {
    const name = document.getElementById('name-input').value.trim();
    if (!name) return;
    pendingName = name;
    rejoinAttempted = false;
    document.getElementById('join-error').classList.add('hidden');
    document.getElementById('join-btn').disabled = true;
    socket.emit('player:join', { name, room_id: JOIN_CODE });
  });

  document.getElementById('name-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('join-btn').click();
  });

  // Buzz the moment a finger lands, not on click: a phone drops the click
  // if the finger moves even a little (a fat or rolling press), so
  // presses went missing. Click stays for keyboard Enter/Space; the
  // disabled guard keeps one press to one buzz.
  const buzzBtn = document.getElementById('buzz-btn');
  function buzz() {
    if (buzzBtn.disabled) return;
    buzzBtn.disabled = true;
    socket.emit('player:buzz');
  }
  buzzBtn.addEventListener('pointerdown', e => { if (e.button === 0) buzz(); });
  buzzBtn.addEventListener('click', buzz);

  // Last statement: the template's guard reads this to tell a fully
  // executed script from one that never loaded or died partway.
  window.qbReady = true;
}());
