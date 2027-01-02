(function () {
  'use strict';

  // The template's inline guard already surfaced the failure; bail out
  // instead of throwing ReferenceError on the io() call below.
  if (typeof io === 'undefined') return;

  const socket = io();

  // ----------------------------------------------------------------
  // State
  // ----------------------------------------------------------------
  const state = {
    phase: 'lobby',
    boards: [],          // ordered board ids from server
    currentBoardIdx: 0,
    scoresData: null,    // latest scores payload from server
    liveQuestion: null,  // server-confirmed reveal state (B1's state:live_question), or null
    modalDismissable: false, // true while the pre-Start peek modal is open (backdrop/✕ close it); false for the live reveal modal (Cancel is the only exit)
    scrollToBoardPending: false, // see scrollToBoard()
    lobbyPlayers: [],            // joined players, for the Start hint and the preview's totals
    uploadFailed: false,         // last upload was rejected and no board is loaded
  };

  // ----------------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------------
  function fmt(v) {
    if (v === 0) return '0';
    if (Number.isInteger(v)) return String(v);
    // Trim trailing zeros but keep up to 1 decimal for common .5 values
    return parseFloat(v.toFixed(2)).toString();
  }

  function el(id) { return document.getElementById(id); }

  function fmtDelta(ms) {
    if (ms == null || isNaN(ms)) return '';
    if (ms < 1000) return `+${ms} ms`;
    return `+${(ms / 1000).toFixed(1)} s`;
  }

  // ----------------------------------------------------------------
  // Phase / view switching
  // ----------------------------------------------------------------
  function showLobby() {
    state.phase = 'lobby';
    toggleLookMenu(false);
    el('phase-badge').className = 'phase-badge lobby';
    el('phase-badge').textContent = 'Not started';
    applyPhaseVisibility();
    updateBoardAreaVisibility();
  }

  function showLive() {
    state.phase = 'live';
    el('phase-badge').className = 'phase-badge live';
    el('phase-badge').textContent = 'Live';
    applyPhaseVisibility();
    updateBoardAreaVisibility();
  }

  // One layout for both phases: .lobby-only cards (upload, Start, share,
  // players) give way to .live-only ones (queue, totals, add-player) in
  // the same columns; the lobby's step rail goes too. The
  // lobby sidebar is sticky, so the joined count stays in view while the
  // QM scrolls the board.
  function applyPhaseVisibility() {
    const live = state.phase === 'live';
    el('view-main').classList.remove('hidden');
    document.querySelectorAll('.lobby-only').forEach(n => n.classList.toggle('hidden', live));
    document.querySelectorAll('.live-only').forEach(n => n.classList.toggle('hidden', !live));
    el('sidebar').classList.toggle('lobby', !live);
    // The lobby is a narrower page than the live board (styles.css
    // .live-body.lobby); the step rail and start bar are .lobby-only.
    el('view-main').classList.toggle('lobby', !live);
    // The live page wears the look; the lobby around the preview is neutral.
    el('sidebar').classList.toggle('look', live);
    // One question panel and one row of looks for both phases: the panel
    // goes over whichever board is showing, the looks above the preview or
    // into the "Change look" menu.
    (live ? el('live-board-wrap') : el('preview-wrap')).append(el('board-modal-overlay'));
    if (live) el('look-menu').append(el('look-options'));
    else el('preview-wrap').before(el('look-options'));
  }

  // The name "Try sample quiz" uploads under. The server sends it back like
  // any file's name, so every tab, and a reload, knows the sample is loaded.
  const SAMPLE_NAME = 'Sample quiz';

  // Everything on the page that depends on whether a quiz is loaded.
  function updateBoardAreaVisibility() {
    const hasBoard = state.boards && state.boards.length > 0;
    el('example-chip').classList.toggle('hidden', hasBoard);
    el('preview-nav').classList.toggle('hidden', !hasBoard);
    el('preview-note').textContent = hasBoard
      ? 'Click a tile to check its question and answer. Only you can see them.'
      : 'This is an example. Upload your quiz to see your own board.';
    // "Upload a quiz before you start" is stale once one is.
    if (hasBoard) el('start-error').classList.add('hidden');
    // One filled button per state, marking the next step: Upload until a
    // board is loaded, Start after. Start stays visible and clickable
    // either way (see its click handler) — only muted.
    el('upload-card').classList.toggle('no-board', !hasBoard);
    // The sample isn't the QM's own upload, so the help stays under it.
    el('upload-card').classList.toggle('is-sample',
      hasBoard && !!state.scoresData && state.scoresData.bundle_name === SAMPLE_NAME);
    el('upload-btn').classList.toggle('is-primary', !hasBoard);
    // Mid-upload the button says "Checking your quiz…"; uploadBundle() puts the
    // right label back when it finishes.
    if (!el('upload-btn').disabled) el('upload-btn').textContent = uploadBtnLabel();
    el('start-btn').classList.toggle('is-muted', !hasBoard);
    updateStartHint();
    updateStepRail(hasBoard);
    // Card badges follow the rail: step 1 current then done, step 3
    // ready once there is something to start.
    el('upload-step-num').textContent = hasBoard ? '✓' : '1';
    el('upload-step-num').className = `step-num ${hasBoard ? 'is-done' : 'is-current'}`;
    el('preview-step-num').className = `step-num${hasBoard ? ' is-current' : ''}`;
    el('start-step-num').className = `step-num${hasBoard ? ' is-ready' : ''}`;
    // Summary row: the name comes from the server, so it survives a reload.
    el('quiz-name').textContent = (state.scoresData && state.scoresData.bundle_name) || 'Quiz loaded';
    el('quiz-counts').textContent = hasBoard ? quizCountsText() : '';
    el('drop-label').textContent = hasBoard ? 'Drop to replace quiz' : 'Drop to upload';
    // Share/players stay quiet until there is a quiz to play.
    el('sidebar').classList.toggle('is-quiet', !hasBoard);
  }

  // A second upload replaces the loaded quiz, so the button says so.
  function uploadBtnLabel() {
    if (state.boards && state.boards.length > 0) return 'Replace quiz';
    return state.uploadFailed ? 'Choose another .zip' : 'Choose quiz .zip';
  }

  // Lobby step rail. Checking the board is optional, so step 2 is never
  // "done": once a board is loaded it is the current step and Start is
  // simply ready.
  function updateStepRail(hasBoard) {
    const states = hasBoard ? ['done', 'current', 'ready'] : ['current', 'upcoming', 'upcoming'];
    el('step-rail').querySelectorAll('.step').forEach((step, i) => {
      step.className = `step is-${states[i]}`;
      if (states[i] === 'current') step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
      step.querySelector('.step-num').textContent = states[i] === 'done' ? '✓' : i + 1;
    });
  }

  // "3 boards · 60 questions" for the summary row, from the scorecard grid.
  function quizCountsText() {
    const grid = (state.scoresData && state.scoresData.grid) || {};
    const boards = Object.keys(grid).length;
    const questions = Object.values(grid).reduce(
      (n, cats) => n + Object.values(cats).reduce((m, cells) => m + Object.keys(cells).length, 0), 0);
    const plural = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
    return `${plural(boards, 'board')} · ${plural(questions, 'question')}`;
  }

  // Set by a successful upload in this tab, consumed by the next
  // state:scores. The server emits that broadcast before the upload's HTTP
  // response returns, but the two can still arrive in either order —
  // uploadBundle() scrolls straight away if the board is already showing.
  function scrollToBoard() {
    state.scrollToBoardPending = false;
    el('preview-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ----------------------------------------------------------------
  // Lobby rendering
  // ----------------------------------------------------------------
  function renderLobbyPlayers(players) {
    const grid = el('lobby-players');
    // A disconnected entry stays listed and counted — Start still adds
    // it — but dimmed, so the QM can see whose phone has dropped.
    grid.innerHTML = players.map(p => `
      <div class="player-item${p.connected === false ? ' offline' : ''}">
        <span class="player-item-name"${p.connected === false ? ' title="Offline. Start still adds them to the scorecard."' : ''}>${esc(p.name)}</span>
        <button class="btn-remove-player" data-pid="${p.player_id}" title="Remove ${esc(p.name)}">✕</button>
      </div>
    `).join('');
    grid.querySelectorAll('.btn-remove-player').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!confirm(`Remove ${btn.title.slice('Remove '.length)}? They can rejoin with the same link or code.`)) return;
        socket.emit('host:player_remove', { player_id: btn.dataset.pid });
      });
    });
    el('lobby-count').textContent = players.length;
    el('lobby-empty').classList.toggle('hidden', players.length > 0);
    state.lobbyPlayers = players;
    updateStartHint();
    renderPreviewTotals();
  }

  // Start snapshots the roster, so say how many it will add and what
  // happens to anyone later — the QM's cue to wait for stragglers.
  // Until a board is loaded the hint names that step instead.
  function updateStartHint() {
    const hasBoard = state.boards && state.boards.length > 0;
    el('start-hint').textContent = hasBoard ? startHintText(state.lobbyPlayers.length) : 'Upload a quiz to start';
  }
  function startHintText(n) {
    if (n === 0) return 'No one has joined yet. Anyone who joins after you start must be added to the scorecard by hand.';
    return `${n} player${n === 1 ? '' : 's'} will go on the scorecard. Anyone who joins later must be added by hand.`;
  }

  // ----------------------------------------------------------------
  // Board rendering
  // ----------------------------------------------------------------
  // Shown in the preview until a quiz is uploaded, so looks can be tried
  // straight away. Its tiles do nothing (.is-example).
  const EXAMPLE = {
    label: 'Board 1 of 2 — Around the world',
    grid: Object.fromEntries(['Capitals', 'Landmarks', 'Rivers and seas', 'Street food', 'Festivals']
      .map(cat => [cat, Object.fromEntries([10, 20, 30, 40, 50].map(val => [val, { state: 'unplayed' }]))])),
    players: ['Meera', 'Arjun', 'Zoya', 'Kabir'].map(name => ({ name })),
  };

  function renderBoard() {
    const board = state.boards[state.currentBoardIdx];
    const grid = state.scoresData && state.scoresData.grid[board];

    if (state.phase !== 'live') renderPreview(board, grid);
    if (!grid) return;

    const label = boardLabel(board);
    // Locked while a question is live — the host must cancel/close it
    // before navigating away (keeps the presentation view's board
    // unambiguous: it's always wherever the live question is).
    const navLocked = !!state.liveQuestion;
    document.querySelectorAll('[data-board-step]').forEach(btn => {
      const target = state.currentBoardIdx + Number(btn.dataset.boardStep);
      btn.disabled = navLocked || target < 0 || target >= state.boards.length;
    });

    if (state.phase === 'live') {
      fillGrid(el('board-grid'), board, grid);
      el('board-label').textContent = label;
      renderTotals(board);
    }
  }

  // Same wording as the presentation view's heading (present.js).
  function boardLabel(board) {
    return `Board ${state.currentBoardIdx + 1} of ${state.boards.length} — ${board}`;
  }

  function renderPreview(board, grid) {
    fillGrid(el('preview-grid'), board, grid || EXAMPLE.grid);
    el('preview-board-label').textContent = grid ? boardLabel(board) : EXAMPLE.label;
    el('preview-stage').classList.toggle('is-example', !grid);
    renderPreviewTotals();
  }

  // Nobody is on the scorecard before Start, so show who will be.
  function renderPreviewTotals() {
    const players = state.boards.length > 0 ? state.lobbyPlayers : EXAMPLE.players;
    el('preview-totals').innerHTML = players
      .map(p => `<tr><td>${esc(p.name)}</td><td>0</td><td>0</td></tr>`).join('');
  }

  function fillGrid(container, board, grid) {
    const categories = Object.keys(grid);

    // Collect all unique values across categories, sort ascending
    const valueSet = new Set();
    categories.forEach(cat => Object.keys(grid[cat]).forEach(v => valueSet.add(parseInt(v, 10))));
    const values = Array.from(valueSet).sort((a, b) => a - b);

    container.innerHTML = '';
    container.style.gridTemplateColumns = `repeat(${categories.length}, minmax(var(--min-col, 0px), 1fr))`;
    // Tile numbers are sized by how many rows share the board.
    container.style.setProperty('--board-rows', values.length || 1);

    // Header row
    categories.forEach(cat => {
      const h = document.createElement('div');
      h.className = 'cell-header';
      h.textContent = cat;
      container.appendChild(h);
    });

    // Value rows
    values.forEach(val => {
      categories.forEach(cat => {
        const qid = `${board}:${cat}:${val}`;
        const cellData = grid[cat] && grid[cat][String(val)];
        const cell = document.createElement('div');
        // No question here: an empty div keeps the place, with no tile.
        if (!cellData) {
          container.appendChild(cell);
          return;
        }
        cell.className = 'cell';
        cell.dataset.qid = qid;

        if (cellData.state === 'unplayed') {
          cell.classList.add('cell-unplayed');
          cell.textContent = val;
        } else if (cellData.state === 'awarded') {
          cell.classList.add(cellData.negative_only ? 'cell-awarded-negative' : 'cell-awarded');
          cell.innerHTML = cellData.entries
            .map(e => `${esc(e.name)} ${e.value >= 0 ? '+' : ''}${fmt(e.value)}`)
            .join('<br>');
        } else {
          cell.classList.add('cell-passed');
          cell.textContent = 'Passed';
        }

        cell.addEventListener('click', () => onCellClick(qid, board, cat, val));
        container.appendChild(cell);
      });
    });

  }

  // ----------------------------------------------------------------
  // Totals
  // ----------------------------------------------------------------
  function renderTotals(board) {
    if (!state.scoresData) return;
    const rows = (state.scoresData.per_board_totals[board] || []);
    const tbody = el('totals-body');
    tbody.innerHTML = rows.map(r => `
      <tr>
        <td>
          <span class="totals-name">${esc(r.name)}</span>
          <button class="btn-remove-player" data-pid="${r.player_id}" title="Remove ${esc(r.name)}">✕</button>
        </td>
        <td>${fmt(r.board_total)}</td>
        <td>${fmt(r.cumulative)}</td>
      </tr>
    `).join('');
    tbody.querySelectorAll('.btn-remove-player').forEach(btn => {
      btn.addEventListener('click', () => {
        const row = rows.find(r => r.player_id === btn.dataset.pid);
        const msg = hasScores(row.player_id)
          ? `Remove ${row.name} and delete their scores? This can't be undone.`
          : `Remove ${row.name} from the scorecard?`;
        if (!confirm(msg)) return;
        socket.emit('host:roster_remove', { player_id: btn.dataset.pid });
      });
    });
  }

  // Any entry on any board, not a non-zero total: +10 and -10 add up to 0.
  function hasScores(pid) {
    return Object.values(state.scoresData.grid).some(cats =>
      Object.values(cats).some(cells =>
        Object.values(cells).some(c => (c.entries || []).some(e => e.player_id === pid))));
  }

  // ----------------------------------------------------------------
  // Queue
  // ----------------------------------------------------------------
  function renderQueue(data) {
    const list = el('queue-list');
    const empty = el('queue-empty');
    const lockedBadge = el('queue-locked-badge');

    if (data.locked) {
      lockedBadge.classList.remove('hidden');
    } else {
      lockedBadge.classList.add('hidden');
    }

    if (data.queue.length === 0) {
      list.innerHTML = '';
      empty.classList.remove('hidden');
    } else {
      empty.classList.add('hidden');
      list.innerHTML = data.queue
        .map((e, i) => {
          const badge = i === 0
            ? `<span class="buzz-delta first">⚡ First</span>`
            : `<span class="buzz-delta">${fmtDelta(e.delta_ms)}</span>`;
          return `<li><span class="queue-name">${i + 1}. ${esc(e.name)}</span>${badge}</li>`;
        })
        .join('');
    }
  }

  // ----------------------------------------------------------------
  // Cell click — pre-Start peek vs. live reveal flow
  // ----------------------------------------------------------------
  // Cells are only ever reachable when no modal is open (the modal
  // physically covers the board grid — see .board-modal-overlay), so
  // there's no toggle-off case and no "different question while one is
  // live" case to special-case here; the server-side guard in
  // question_reveal remains as defense-in-depth for races/multiple host
  // tabs.
  function onCellClick(qid, board, cat, val) {
    if (state.phase === 'live') {
      socket.emit('host:question_reveal', { question_id: qid });
      return;
    }
    showQuestionPeek(qid, board, cat, val);
  }

  // ----------------------------------------------------------------
  // Board modal — shared shell for the pre-Start peek and the live
  // reveal flow. Covers only the board (see applyPhaseVisibility), so the
  // looks stay usable throughout, and while live the sidebar does too.
  // ----------------------------------------------------------------
  function openBoardModal(html) {
    const modal = el('board-modal');
    const overlay = el('board-modal-overlay');
    const opening = overlay.classList.contains('hidden');
    modal.innerHTML = html;
    overlay.classList.remove('hidden');
    // The modal centres in the board area, which can sit partly below the
    // fold — bring it to the middle of the window. Only on first open: the
    // reveal panel re-renders in place (e.g. on answer reveal) and must not
    // jump the page each time.
    if (opening) {
      modal.scrollTop = 0;
      modal.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    return modal;
  }

  function closeBoardModal() {
    el('board-modal-overlay').classList.add('hidden');
    el('board-modal').innerHTML = '';
    state.modalDismissable = false;
  }

  // Backdrop click only closes the dismissable (peek) case — the live
  // reveal modal's only exit is the Cancel button, behind its own
  // confirmation.
  el('board-modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'board-modal-overlay' && state.modalDismissable) closeBoardModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.modalDismissable) closeBoardModal();
  });

  // Shared question/media/answer content — the piece both callers need.
  function questionContentHtml(question, questionMedia, answer, answerMedia, answerLabel = 'Answer:') {
    const mediaHtml = mediaImagesHtml(questionMedia, 'peek-media');
    const answerMediaHtml = mediaImagesHtml(answerMedia, 'peek-media');
    return `
      <div class="peek-question">${esc(question || '')}</div>
      ${mediaHtml ? `<div class="peek-media-row">${mediaHtml}</div>` : ''}
      <div class="peek-answer"><strong>${answerLabel}</strong> ${esc(answer || '')}</div>
      ${answerMediaHtml ? `<div class="peek-media-row">${answerMediaHtml}</div>` : ''}
    `;
  }

  function showQuestionPeek(qid, board, cat, val) {
    const grid = state.scoresData && state.scoresData.grid[board];
    const cellData = grid && grid[cat] && grid[cat][String(val)];
    if (!cellData) return;

    state.modalDismissable = true;
    openBoardModal(`
      <div class="panel-header">
        <span class="panel-title">${esc(cat)} · ${val}</span>
      </div>
      ${questionContentHtml(cellData.question, cellData.question_media, cellData.answer, cellData.answer_media)}
      <div class="panel-foot"><button class="btn-close-question" id="btn-close-peek">Close</button></div>
    `);
    el('btn-close-peek').addEventListener('click', closeBoardModal);
  }

  // ----------------------------------------------------------------
  // Live reveal panel — question always shown, answer host-private
  // from the moment of reveal, scoring rows once answer_shown
  // ----------------------------------------------------------------
  function showRevealPanel(live) {
    const beforeReveal = live.status === 'revealed';
    let scoringHtml = '';
    let actionHtml = '<button class="btn-close-question" id="btn-reveal-answer">Reveal answer to players</button>';
    if (live.status === 'answer_shown') {
      const roster = (state.scoresData && state.scoresData.roster) || [];
      const existing = {};
      const grid = state.scoresData && state.scoresData.grid[live.board];
      const cellData = grid && grid[live.category] && grid[live.category][String(live.value)];
      if (cellData && cellData.entries) {
        cellData.entries.forEach(e => { existing[e.player_id] = e.value; });
      }
      const rows = roster.map(({ player_id, name }) => {
        const v = existing[player_id];
        const inputVal = v !== undefined ? v : '';
        return `
          <div class="panel-player-row">
            <span class="panel-player-name">${esc(name)}</span>
            <input type="number" class="score-input" data-pid="${player_id}"
                   value="${inputVal}" placeholder="—" step="any">
            <button class="btn-quickfill" data-pid="${player_id}" data-val="${live.value}">+${live.value}</button>
            <button class="btn-quickfill" data-pid="${player_id}" data-val="-${live.value}">-${live.value}</button>
          </div>
        `;
      }).join('');
      scoringHtml = `<div class="panel-players" id="panel-players">${rows}</div>`;
      actionHtml = `
        <button class="btn-close-question" id="btn-close-question">Save scores and close</button>
        <div class="panel-hint">Leave a player blank if they didn't score</div>
      `;
    }

    state.modalDismissable = false;
    const modal = openBoardModal(`
      <div class="panel-header">
        <span class="panel-title">${esc(live.category)} · ${live.value}</span>
        ${live.reviewing ? '<span class="panel-default">Reviewing</span>' : ''}
      </div>
      ${questionContentHtml(live.question, live.question_media, live.answer, live.answer_media,
    beforeReveal ? 'Answer, only you can see it:' : 'Answer:')}
      ${scoringHtml}
      <div class="panel-foot">
        ${actionHtml}
        <button class="btn-cancel-reveal" id="btn-cancel-reveal">Cancel question</button>
      </div>
    `);

    if (beforeReveal) {
      el('btn-reveal-answer').addEventListener('click', () => socket.emit('host:answer_reveal'));
    }

    if (live.status === 'answer_shown') {
      modal.querySelectorAll('.btn-quickfill').forEach(btn => {
        btn.addEventListener('click', () => {
          modal.querySelector(`.score-input[data-pid="${btn.dataset.pid}"]`).value = btn.dataset.val;
        });
      });
      el('btn-close-question').addEventListener('click', () => submitQuestion(live.question_id));
    }

    el('btn-cancel-reveal').addEventListener('click', confirmCancelReveal);
  }

  function confirmCancelReveal() {
    if (!confirm("Cancel this question? Scores you've typed won't be saved.")) return;
    socket.emit('host:question_cancel');
  }

  // When state:scores arrives while the reveal panel's scoring rows are
  // open, add any new roster members without wiping already-typed values.
  function updateScoringPanelRoster() {
    if (!state.liveQuestion || state.liveQuestion.status !== 'answer_shown' || !state.scoresData) return;
    const playersContainer = el('panel-players');
    if (!playersContainer) return;

    const roster = state.scoresData.roster || [];
    const existing = new Set(
      Array.from(playersContainer.querySelectorAll('.score-input')).map(i => i.dataset.pid)
    );
    const val = state.liveQuestion.value;

    roster.forEach(({ player_id, name }) => {
      if (existing.has(player_id)) return;
      const row = document.createElement('div');
      row.className = 'panel-player-row';
      row.innerHTML = `
        <span class="panel-player-name">${esc(name)}</span>
        <input type="number" class="score-input" data-pid="${player_id}"
               value="" placeholder="—" step="any">
        <button class="btn-quickfill" data-pid="${player_id}" data-val="${val}">+${val}</button>
        <button class="btn-quickfill" data-pid="${player_id}" data-val="-${val}">-${val}</button>
      `;
      row.querySelectorAll('.btn-quickfill').forEach(btn => {
        btn.addEventListener('click', () => {
          row.querySelector(`.score-input[data-pid="${player_id}"]`).value = btn.dataset.val;
        });
      });
      playersContainer.appendChild(row);
    });
  }

  function submitQuestion(qid) {
    const modal = el('board-modal');
    const scores = {};
    modal.querySelectorAll('.score-input').forEach(input => {
      const v = input.value.trim();
      if (v !== '') {
        const num = parseFloat(v);
        if (!isNaN(num)) scores[input.dataset.pid] = num;
      }
    });
    socket.emit('host:question_submit', { question_id: qid, scores });
    // Panel closes when the server confirms via state:live_question
    // (live_question: null) — not optimistically here.
  }

  // ----------------------------------------------------------------
  // XSS-safe text escaping
  // ----------------------------------------------------------------
  function esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showRevealError(message) {
    const errEl = el('reveal-error');
    errEl.textContent = message;
    errEl.classList.remove('hidden');
  }

  // ----------------------------------------------------------------
  // Socket events
  // ----------------------------------------------------------------
  socket.on('connect', () => {
    socket.emit('host:join', { room_id: JOIN_CODE });
  });

  // Same race as the player buzzer (see player.js): socket.io flushes any
  // emit buffered during a disconnect before this file's own 'connect'
  // handler gets to re-send host:join, so a buffered host action can reach
  // the server before it's re-registered this connection — every handler
  // in events.py already no-ops safely on that, but silently, with no
  // feedback. Gate the whole interactive area instead of each button
  // individually; cleared in state:full once the reconnect actually lands.
  socket.on('disconnect', () => {
    document.querySelector('.host-wrap').classList.add('reconnecting');
    el('reconnect-badge').classList.remove('hidden');
  });

  socket.on('state:full', (data) => {
    document.querySelector('.host-wrap').classList.remove('reconnecting');
    el('reconnect-badge').classList.add('hidden');

    // Set up join URL in lobby
    const joinUrl = `${window.location.origin}/play/${data.join_code}`;
    el('join-url-input').value = joinUrl;

    state.boards = (data.scores && data.scores.boards) || [];
    state.scoresData = data.scores;
    state.liveQuestion = data.live_question || null;

    if (data.phase === 'live') {
      showLive();
      renderQueue(data.queue);
    } else {
      showLobby();
      renderLobbyPlayers(data.lobby_players || []);
    }

    // Board state must reflect an already-successful upload on
    // reconnect/second-tab, not just on the tab that did the upload —
    // previously this only happened in the live branch, so a reload
    // after uploading but before Start showed an empty board.
    updateBoardAreaVisibility();
    renderBoard();
    if (state.liveQuestion) showRevealPanel(state.liveQuestion);
  });

  socket.on('state:players', ({ players }) => {
    if (state.phase === 'lobby') renderLobbyPlayers(players);
  });

  socket.on('state:phase', ({ phase }) => {
    if (phase === 'live') {
      // This event fires exactly once, at the moment Start is clicked —
      // not on every reconnect (state:full handles that separately) — so
      // this is the right, and only, place to reset the pre-Start
      // preview back to a clean slate: Board 1, no leftover peek/reveal
      // modal from wherever the host had navigated to during preview.
      state.currentBoardIdx = 0;
      closeBoardModal();
      showLive();
      if (state.scoresData) renderBoard();
    }
  });

  socket.on('state:scores', (data) => {
    state.scoresData = data;
    state.boards = data.boards || [];
    // Keep currentBoardIdx in bounds
    if (state.currentBoardIdx >= state.boards.length) state.currentBoardIdx = 0;
    updateBoardAreaVisibility();
    renderBoard();
    updateScoringPanelRoster();
    if (state.scrollToBoardPending && state.boards.length > 0) scrollToBoard();
  });

  socket.on('state:live_question', ({ live_question }) => {
    el('reveal-error').classList.add('hidden');
    state.liveQuestion = live_question;
    renderBoard();
    if (state.liveQuestion) {
      showRevealPanel(state.liveQuestion);
    } else {
      closeBoardModal();
    }
  });

  socket.on('state:look', ({ look }) => {
    document.querySelectorAll('[data-look]:not(.look-option)').forEach(n => { n.dataset.look = look; });
    el('look-options').querySelectorAll('.look-option').forEach(option => {
      option.setAttribute('aria-pressed', String(option.dataset.look === look));
    });
  });

  socket.on('state:queue', (data) => {
    renderQueue(data);
  });

  socket.on('error', ({ message, context }) => {
    console.error('Server error:', message, context);
    if (context === 'start_quiz') {
      // A rejected host:start_quiz (server-side backstop for the client-side
      // check below) must not leave the Start button stuck disabled with no
      // feedback — re-enable it and surface the message.
      el('start-btn').disabled = false;
      const errEl = el('start-error');
      errEl.textContent = message;
      errEl.classList.remove('hidden');
    } else if (['question_reveal', 'answer_reveal', 'question_cancel', 'question_submit', 'board_select'].includes(context)) {
      showRevealError(message);
    }
  });

  // ----------------------------------------------------------------
  // UI event handlers
  // ----------------------------------------------------------------

  // Copy join URL
  el('copy-btn').addEventListener('click', () => {
    const input = el('join-url-input');
    input.select();
    navigator.clipboard.writeText(input.value).then(() => {
      el('copy-btn').textContent = 'Copied';
      setTimeout(() => { el('copy-btn').textContent = 'Copy'; }, 1500);
    }).catch(() => {
      document.execCommand('copy');
    });
  });

  // Theme override for this browser (theme.js) — also repaints this
  // browser's summary window.
  window.qbTheme.mountToggle(el('theme-toggle'));

  // Board look: room state, so this only asks, and the page shows whatever
  // state:look answers. Picking one from the live menu closes it.
  el('look-options').addEventListener('click', e => {
    const option = e.target.closest('.look-option');
    if (!option) return;
    socket.emit('host:look_select', { look: option.dataset.look });
    if (lookMenuOpen()) { toggleLookMenu(false); el('look-btn').focus(); }
  });

  function lookMenuOpen() { return !el('look-menu').classList.contains('hidden'); }
  function toggleLookMenu(open) {
    el('look-menu').classList.toggle('hidden', !open);
    el('look-btn').setAttribute('aria-expanded', String(open));
  }
  el('look-btn').addEventListener('click', () => toggleLookMenu(!lookMenuOpen()));
  // A click outside only closes the menu. Caught on its way down and
  // stopped, so it can't also open the tile underneath, which would show
  // that question to everyone.
  document.addEventListener('click', e => {
    if (!lookMenuOpen() || e.target.closest('#look-menu, #look-btn')) return;
    e.preventDefault();
    e.stopPropagation();
    toggleLookMenu(false);
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !lookMenuOpen()) return;
    toggleLookMenu(false);
    el('look-btn').focus();
  });

  // Start quiz. Always clickable (never a silently-disabled dead end,
  // same lesson as the upload button below) — clicking with no content
  // uploaded yet shows a message immediately instead of doing nothing.
  el('start-btn').addEventListener('click', () => {
    if (!state.boards || state.boards.length === 0) {
      const errEl = el('start-error');
      errEl.textContent = 'Upload a quiz before you start';
      errEl.classList.remove('hidden');
      return;
    }
    el('start-error').classList.add('hidden');
    el('start-btn').disabled = true;
    socket.emit('host:start_quiz');
  });

  // Upload quiz bundle — a single button. Clicking it opens the native
  // file picker (no separate "choose" vs "upload" steps to get wrong);
  // picking a .zip there uploads it immediately.
  el('upload-btn').addEventListener('click', () => {
    el('bundle-input').click();
  });

  el('sample-btn').addEventListener('click', () => uploadBundle(null));

  el('bundle-input').addEventListener('change', () => {
    if (el('bundle-input').files.length) uploadBundle(el('bundle-input').files[0]);
  });

  // Drag-and-drop: a file dropped anywhere on the upload card uploads the
  // same way as picking one. The server validates it, so a non-zip gets
  // the usual error list rather than a silent refusal here.
  const uploadCard = el('upload-card');
  const draggingFiles = e => Array.from(e.dataTransfer.types || []).includes('Files');
  uploadCard.addEventListener('dragover', e => {
    if (!draggingFiles(e)) return;
    e.preventDefault();
    uploadCard.classList.add('is-dragover');
  });
  uploadCard.addEventListener('dragleave', e => {
    if (!uploadCard.contains(e.relatedTarget)) uploadCard.classList.remove('is-dragover');
  });
  uploadCard.addEventListener('drop', e => {
    if (!draggingFiles(e)) return;
    e.preventDefault();
    uploadCard.classList.remove('is-dragover');
    if (e.dataTransfer.files.length && !el('upload-btn').disabled) uploadBundle(e.dataTransfer.files[0]);
  });
  // A file dropped anywhere else would make the browser navigate to it,
  // taking the QM out of the control center mid-game.
  ['dragover', 'drop'].forEach(type => window.addEventListener(type, e => {
    if (draggingFiles(e)) e.preventDefault();
  }));

  // Renders `items` (through formatFn, XSS-escaped) as <li>s inside listEl.
  // No truncation — .upload-alert-list's CSS scroll-caps the box instead of
  // a click-to-expand step, so this just renders everything. Errors block
  // the upload outright, so there's nothing to hide; warnings use
  // renderWarnings below instead, which does truncate.
  function renderAlertList(listEl, items, formatFn) {
    listEl.innerHTML = items.map(item => `<li>${esc(formatFn(item))}</li>`).join('');
  }

  // The loader's warning for an unused picture (bundle_loader.py
  // parse_bundle), matched here only to group them. Anything else, such as a
  // category with no question for a value, is listed as written.
  const UNUSED_MEDIA_WARNING = /^Media file (['"])(.+)\1 is not referenced by any question in the quiz$/;

  // Warnings never block Start, so they collapse to one line. Shown on
  // both success and failure — one code path, so a failed upload doesn't
  // drop them.
  function renderWarnings(warnings) {
    const box = el('upload-warnings');
    if (!warnings || !warnings.length) {
      box.classList.add('hidden');
      return;
    }
    el('upload-warnings-title').textContent =
      `⚠ ${warnings.length} warning${warnings.length === 1 ? '' : 's'} — you can still start`;

    const unused = [], other = [];
    warnings.forEach(w => {
      const m = UNUSED_MEDIA_WARNING.exec(w);
      if (m) unused.push(m[2]); else other.push(w);
    });
    const list = items => `<ul class="upload-alert-list">${items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>`;
    let html = '';
    if (unused.length) {
      const n = unused.length;
      html += `<p class="upload-alert-title">${n} media file${n === 1 ? " isn't" : "s aren't"} used by any question</p>${list(unused)}`;
    }
    if (other.length) html += list(other);
    el('upload-warnings-body').innerHTML = html;
    box.open = false;
    box.classList.remove('hidden');
  }

  // A rejected file never disturbs a loaded quiz (the server keeps it),
  // so the heading says which of the two situations this is.
  function renderErrors(errors, filename) {
    const box = el('upload-errors');
    el('upload-errors-title').textContent = state.boards.length > 0
      ? `We couldn't load ${filename}. Your current quiz hasn't changed.`
      : `We couldn't load ${filename}`;
    renderAlertList(el('upload-errors-list'), errors, e => (e.row ? `Row ${e.row}: ` : '') + e.message);
    box.classList.remove('hidden');
  }

  // `file` is null for "Try sample quiz": it fetches the zip behind
  // "Download sample quiz" and uploads that like any other file.
  async function uploadBundle(file) {
    const fileInput = el('bundle-input');
    const btn = el('upload-btn');
    const sampleBtn = el('sample-btn');
    const trying = !file;
    const shownName = trying ? 'the sample quiz' : file.name;
    const successEl = el('upload-success');

    const replacing = state.boards.length > 0;
    state.uploadFailed = false;
    btn.disabled = true;
    sampleBtn.disabled = true;
    (trying ? sampleBtn : btn).innerHTML =
      `<span class="spinner" aria-hidden="true"></span>${trying ? 'Loading…' : 'Checking your quiz…'}`;
    el('upload-errors').classList.add('hidden');
    el('upload-warnings').classList.add('hidden');
    successEl.classList.add('hidden');

    try {
      if (trying) {
        const sample = await fetch(el('sample-link').href);
        if (!sample.ok) throw new Error('sample quiz unavailable');
        file = new File([await sample.blob()], SAMPLE_NAME);
      }
      const formData = new FormData();
      formData.append('bundle', file);
      const res = await fetch(`/host/${JOIN_CODE}/${HOST_TOKEN}/upload`, {
        method: 'POST',
        body: formData,
      });
      const body = await res.json();

      if (res.ok) {
        // A first upload needs no message — the summary row is the
        // confirmation. A replace looks the same before and after, so say so.
        if (replacing) {
          successEl.textContent = `Replaced with ${file.name}`;
          successEl.classList.remove('hidden');
        }
        renderWarnings(body.warnings);
        // Board itself renders via the server's state:scores broadcast —
        // this handler only owns the upload card's own feedback, plus
        // taking the QM to the preview they need to check next.
        if (state.boards.length > 0) scrollToBoard();
        else state.scrollToBoardPending = true;
      } else {
        state.uploadFailed = !trying;
        renderErrors(body.errors, shownName);
        renderWarnings(body.warnings);
        // A failed (re-)upload must not disturb an already-loaded board —
        // nothing here touches state.boards/renderBoard().
      }
    } catch {
      state.uploadFailed = !trying;
      renderErrors([{ row: null, message: "Couldn't reach the server. Check your connection and try again." }], shownName);
    } finally {
      btn.disabled = false;
      btn.textContent = uploadBtnLabel();
      sampleBtn.disabled = false;
      sampleBtn.textContent = 'Try sample quiz';
      fileInput.value = ''; // allow re-selecting the same file to retry
    }
  }

  // Board navigation — also notifies the server (host:board_select) so
  // the presentation view can follow free browsing when nothing's live.
  // Unreachable while a question is live: the buttons are disabled by
  // renderBoard()'s navLocked check above.
  document.querySelectorAll('[data-board-step]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.currentBoardIdx += Number(btn.dataset.boardStep);
      closeBoardModal();
      renderBoard();
      socket.emit('host:board_select', { board_index: state.currentBoardIdx });
    });
  });

  // Queue controls
  el('btn-freeze').addEventListener('click', () => socket.emit('host:queue_freeze'));
  el('btn-reset').addEventListener('click', () => socket.emit('host:queue_reset'));

  // Add player
  el('btn-add-player').addEventListener('click', () => {
    const input = el('add-player-input');
    const name = input.value.trim();
    if (!name) return;
    socket.emit('host:roster_add', { name });
    input.value = '';
  });

  el('add-player-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') el('btn-add-player').click();
  });


  // Last statement: the template's guard reads this to tell a fully
  // executed script from one that never loaded or died partway.
  window.qbReady = true;
}());
