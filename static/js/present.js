(function () {
  'use strict';

  // The template's inline guard already surfaced the failure; bail out
  // instead of throwing ReferenceError on the io() call below.
  if (typeof io === 'undefined') return;

  const socket = io();

  const state = {
    boardName: null,
    boardIndex: 0,
    boardCount: 1,
    board: {},
    liveQuestion: null,
  };

  function el(id) { return document.getElementById(id); }

  function esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmt(v) {
    if (v === 0) return '0';
    if (Number.isInteger(v)) return String(v);
    return parseFloat(v.toFixed(2)).toString();
  }

  function fmtDelta(ms) {
    if (ms == null || isNaN(ms)) return '';
    if (ms < 1000) return `+${ms} ms`;
    return `+${(ms / 1000).toFixed(1)} s`;
  }

  // ----------------------------------------------------------------
  // Stage slides — board / question / answer are mutually exclusive.
  // ----------------------------------------------------------------
  function hideAllSlides() {
    el('present-board-slide').classList.add('hidden');
    el('present-question-slide').classList.add('hidden');
    el('present-answer-slide').classList.add('hidden');
  }

  function renderBoardSlide() {
    hideAllSlides();
    el('present-board-slide').classList.remove('hidden');

    const grid = state.board || {};
    const categories = Object.keys(grid);
    const valueSet = new Set();
    categories.forEach(cat => Object.keys(grid[cat]).forEach(v => valueSet.add(parseInt(v, 10))));
    const values = Array.from(valueSet).sort((a, b) => a - b);

    const container = el('present-board-grid');
    container.innerHTML = '';
    container.style.gridTemplateColumns = `repeat(${categories.length || 1}, minmax(0, 1fr))`;

    categories.forEach(cat => {
      const h = document.createElement('div');
      h.className = 'cell-header';
      h.textContent = cat;
      container.appendChild(h);
    });

    // Tile numbers are sized by how many rows share the board.
    container.style.setProperty('--board-rows', values.length || 1);

    values.forEach(val => {
      categories.forEach(cat => {
        const cellData = grid[cat] && grid[cat][String(val)];
        const cell = document.createElement('div');
        // No question here: an empty div keeps the place, with no tile.
        if (!cellData) {
          container.appendChild(cell);
          return;
        }
        cell.className = 'cell';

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
        container.appendChild(cell);
      });
    });
  }

  // ----------------------------------------------------------------
  // Stage: question slide (also decides whether to hand off to the
  // dedicated answer slide below)
  // ----------------------------------------------------------------
  function renderQuestionSlide(live) {
    hideAllSlides();
    const questionSlide = el('present-question-slide');
    questionSlide.classList.remove('hidden');

    const questionTextEl = el('present-question-text');
    questionTextEl.style.fontSize = '';
    questionSlide.classList.remove('overflowing');
    questionTextEl.textContent = live.question || '';
    el('present-question-media').innerHTML = mediaImagesHtml(live.question_media, 'present-media');

    // Clear the previous question's answer before anything is measured:
    // measuring with it still shown makes its divider line fade out on
    // the new question.
    const answerEl = el('present-answer');
    if (!live.answer) {
      answerEl.textContent = '';
      answerEl.classList.remove('answer-shown');
    }

    // Shrink the question to fit before deciding anything about the answer,
    // so a long question-only slide (no answer revealed yet) doesn't have
    // its top silently clipped — same failure mode fitSlideText already
    // guards against on the answer slide below.
    fitToStage(questionSlide, questionTextEl);

    if (!live.answer) return;

    // Decide inline fade-in (today's behavior) vs. the dedicated full-stage
    // answer slide: an answer with its own image always gets the full
    // slide (there's nowhere to show it alongside the question); otherwise
    // measure whether the answer would fit here. answerEl is still
    // collapsed (max-height: 0) at this point, so scrollHeight reads its
    // true content height with no visible flash, and the whole decision
    // resolves before this frame paints.
    answerEl.textContent = live.answer;
    const slide = questionSlide;
    const stage = el('present-stage-box');
    const hasOwnMedia = (live.answer_media || []).length > 0;

    // slide has `height: 100%` in CSS (needed so its own content centers
    // within the stage) — reading its scrollHeight directly would just
    // report the stage's full height, not the content's natural size. Drop
    // to auto height only for this synchronous measurement, then restore.
    // This captures everything except the answer, since answerEl's own
    // max-height: 0 still clamps its contribution here to nothing — so its
    // natural height is measured separately via its own scrollHeight
    // (which, same as the slide, ignores its *own* clamp) and added back.
    slide.style.height = 'auto';
    const questionOnlyHeight = slide.scrollHeight;
    slide.style.height = '';
    const contentHeight = questionOnlyHeight + answerEl.scrollHeight;

    const stageStyle = getComputedStyle(stage);
    const availableHeight = stage.clientHeight
      - parseFloat(stageStyle.paddingTop) - parseFloat(stageStyle.paddingBottom);
    const wouldOverflow = contentHeight > availableHeight;

    if (hasOwnMedia || wouldOverflow) {
      answerEl.textContent = '';
      answerEl.classList.remove('answer-shown');
      renderAnswerSlide(live);
    } else {
      answerEl.classList.add('answer-shown');
    }
  }

  // ----------------------------------------------------------------
  // Stage: dedicated answer slide — question and its media do not persist
  // here by design; only reached via renderQuestionSlide's decision above.
  // ----------------------------------------------------------------
  // Shrink-to-fit's floor and step are a share of the window, like every
  // other size on this page: a fixed 20px floor is readable on a laptop but
  // tiny on a TV. 20px stays as the floor for small windows.
  function fitToStage(slideEl, textEl) {
    const minFontPx = Math.max(20, window.innerHeight * 0.025);
    fitSlideText(slideEl, textEl, minFontPx, Math.max(2, minFontPx / 5));
  }
  let answerSlideRenderId = 0;

  // Resolves once every <img> in container has finished loading (or
  // errored) — an image's natural size affects layout, so the fit
  // calculation below must not run before it's known.
  function waitForImages(container) {
    const imgs = Array.from(container.querySelectorAll('img'));
    return Promise.all(imgs.map(img => {
      if (img.complete) return Promise.resolve();
      return new Promise(resolve => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      });
    }));
  }

  // Shrinks textEl until slideEl's content fits the stage, down to a
  // floor — below which it's better to read the rest via scrolling than to
  // render it unreadably small. Shared by the question slide and the
  // dedicated answer slide (fontEl/slideEl differ; measurement and fallback
  // are identical). Reuses the "temporarily height: auto, read
  // scrollHeight, restore" idiom used elsewhere in this file.
  function fitSlideText(slideEl, textEl, minFontPx, stepPx) {
    const stage = el('present-stage-box');

    const stageStyle = getComputedStyle(stage);
    const availableHeight = stage.clientHeight
      - parseFloat(stageStyle.paddingTop) - parseFloat(stageStyle.paddingBottom);

    // Images are capped as a share of the stage (styles.css). A percentage
    // would stop applying while measure() sets the slide to auto height, so
    // a large picture counted at full size and shrank the text for nothing.
    stage.style.setProperty('--stage-h', `${availableHeight}px`);

    function measure() {
      slideEl.style.height = 'auto';
      const height = slideEl.scrollHeight;
      slideEl.style.height = '';
      return height;
    }

    let fontPx = parseFloat(getComputedStyle(textEl).fontSize);
    while (measure() > availableHeight && fontPx > minFontPx) {
      fontPx = Math.max(minFontPx, fontPx - stepPx);
      textEl.style.fontSize = `${fontPx}px`;
    }

    // Still doesn't fit even at the floor: fall back to a scrollable view
    // anchored at the true top, rather than leaving it centered — centered
    // overflow inside a scrollable box makes the *start* of the content
    // unreachable by scrolling (scrollTop can't go negative), silently
    // cutting off however much overflows above the natural center.
    slideEl.classList.toggle('overflowing', measure() > availableHeight);
  }

  function renderAnswerSlide(live) {
    hideAllSlides();
    el('present-answer-slide').classList.remove('hidden');

    const textEl = el('present-answer-slide-text');
    const mediaEl = el('present-answer-slide-media');
    textEl.textContent = live.answer || '';
    textEl.style.fontSize = '';
    el('present-answer-slide').classList.remove('overflowing');
    mediaEl.innerHTML = mediaImagesHtml(live.answer_media, 'present-media');

    // Guard against a slow image load resolving after the host has
    // already moved on (cancelled, revealed something else) by the time
    // it finishes — only the most recent render's fit is ever applied.
    const renderId = ++answerSlideRenderId;
    waitForImages(mediaEl).then(() => {
      if (renderId !== answerSlideRenderId) return;
      fitToStage(el('present-answer-slide'), textEl);
    });
  }

  // ----------------------------------------------------------------
  // Sidebar: totals + queue
  // ----------------------------------------------------------------
  function renderTotals(rows) {
    el('present-totals-body').innerHTML = (rows || []).map(r => `
      <tr>
        <td>${esc(r.name)}</td>
        <td>${fmt(r.board_total)}</td>
        <td>${fmt(r.cumulative)}</td>
      </tr>
    `).join('');
  }

  function renderQueue(data) {
    const list = el('present-queue-list');
    const empty = el('present-queue-empty');
    const lockedBadge = el('present-queue-locked-badge');

    lockedBadge.classList.toggle('hidden', !data.locked);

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
  // Celebration and Diwali: a short burst when a tile gains its first
  // positive score
  // ----------------------------------------------------------------
  // Tiles holding a positive score, per board index, as last seen. A board
  // with no entry is being shown for the first time, so nothing on it is new.
  let positiveTiles = {};

  function celebrateNewScores() {
    const now = new Set();
    Object.entries(state.board).forEach(([cat, cells]) => {
      Object.entries(cells).forEach(([val, cell]) => {
        if ((cell.entries || []).some(e => e.value > 0)) now.add(`${cat}\n${val}`);
      });
    });
    const before = positiveTiles[state.boardIndex];
    positiveTiles[state.boardIndex] = now;
    if (before && Array.from(now).some(tile => !before.has(tile))) celebrate();
  }

  // Few, large pieces in both: this is usually watched over a video call,
  // where fine moving detail turns to blocks.
  function celebrate() {
    const burst = { celebration: confetti, diwali: fireworks }[el('present-wrap').dataset.look];
    if (!burst || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const layer = document.createElement('div');
    layer.className = 'party-burst';
    burst(layer);
    document.querySelector('.present-wrap').appendChild(layer);
    setTimeout(() => layer.remove(), 2300);
  }

  function confetti(layer) {
    for (let i = 0; i < 56; i++) {
      const piece = document.createElement('i');
      piece.style.background = `var(--party-${i % 5 + 1})`;
      layer.appendChild(piece);
      // Two poppers, one from each bottom corner, firing up and inwards.
      const fromLeft = i % 2 === 0;
      const x = (fromLeft ? 1 : -1) * (8 + Math.random() * 60);
      const peak = -(45 + Math.random() * 50);
      const spin = 360 + Math.random() * 720;
      piece.style.left = fromLeft ? '0' : '100%';
      piece.animate([
        { transform: 'translate(0, 0) rotate(0deg)', easing: 'cubic-bezier(.1,.7,.4,1)' },
        { transform: `translate(${x * .8}vw, ${peak}vh) rotate(${spin * .5}deg)`, offset: .4, easing: 'cubic-bezier(.5,0,.9,.6)' },
        { transform: `translate(${x}vw, 10vh) rotate(${spin}deg)` },
      ], { duration: 1700 + Math.random() * 500, fill: 'forwards' });
    }
  }

  // Four fireworks, one after another: each rises from a diya, opens into a
  // ring of rays and fades.
  function fireworks(layer) {
    // Diyas to rise from, as their distance from the middle of the row in
    // artwork units (styles.css, --u), and how far down the window each opens.
    const shots = [[-48, 30], [16, 20], [-16, 38], [48, 26]];
    shots.forEach(([x, top], n) => {
      const firework = document.createElement('div');
      firework.className = 'firework';
      firework.style.left = `calc(50% + ${x} * var(--u))`;
      firework.style.top = `${top}vh`;
      const delay = n * 260;
      const add = (colour, frames, timing) => {
        const piece = document.createElement('i');
        piece.style.background = `var(--party-${colour % 3 + 1})`;
        firework.appendChild(piece);
        piece.animate(frames, { fill: 'both', ...timing });
        return piece;
      };
      add(0, [
        { transform: `translateY(calc(${100 - top}vh - 9 * var(--u)))`, opacity: 1 },
        { transform: 'translateY(0)', opacity: 1, offset: .99 },
        { transform: 'translateY(0)', opacity: 0 },
      ], { delay, duration: 450, easing: 'cubic-bezier(.2,.6,.4,1)' }).className = 'spark';
      const ring = (count, reach, colour) => {
        for (let i = 0; i < count; i++) {
          const turn = `rotate(${360 * i / count}deg)`;
          add(colour, [
            { transform: `${turn} translateY(-1vh) scaleY(.3)`, opacity: 0 },
            { transform: `${turn} translateY(-${reach * .6}vh) scaleY(1)`, opacity: 1, offset: .25 },
            { transform: `${turn} translateY(-${reach * .95}vh) scaleY(.9)`, opacity: .9, offset: .6 },
            { transform: `${turn} translateY(-${reach}vh) scaleY(.4)`, opacity: 0 },
          ], { delay: delay + 420, duration: 950, easing: 'ease-out' });
        }
      };
      ring(16, 17, n);
      ring(8, 9, n + 1);
      layer.appendChild(firework);
    });
  }

  // ----------------------------------------------------------------
  // Socket events
  // ----------------------------------------------------------------
  socket.on('connect', () => {
    positiveTiles = {};  // scores missed while disconnected aren't news
    socket.emit('present:join', { room_id: JOIN_CODE });
  });

  socket.on('state:look', ({ look }) => {
    el('present-wrap').dataset.look = look;
    queueRefit();
  });

  socket.on('state:presentation', (data) => {
    state.boardName = data.board_name;
    state.boardIndex = data.board_index;
    state.boardCount = data.board_count;
    state.board = data.board || {};
    state.liveQuestion = data.live_question;

    el('present-board-label').textContent = state.boardName
      ? `Board ${state.boardIndex + 1} of ${state.boardCount} — ${state.boardName}`
      : 'Waiting for quiz content…';

    renderTotals(data.totals);
    celebrateNewScores();

    if (state.liveQuestion) {
      el('present-reviewing-badge').classList.toggle('hidden', !state.liveQuestion.reviewing);
      renderQuestionSlide(state.liveQuestion);
    } else {
      el('present-reviewing-badge').classList.add('hidden');
      renderBoardSlide();
    }
  });

  socket.on('state:queue', (data) => {
    renderQueue(data);
  });

  // Last statement: the template's guard reads this to tell a fully
  // executed script from one that never loaded or died partway.
  // Re-fit the visible question or answer text when the window changes
  // size (dragged onto the TV, or made full screen mid-question) — the
  // font size fitSlideText settled on was for the old size. Doesn't
  // re-decide inline answer vs answer slide; that stays as revealed.
  // A look change can move the padding, so it re-fits too.
  let refitQueued = false;
  function queueRefit() {
    if (refitQueued) return;
    refitQueued = true;
    requestAnimationFrame(() => {
      refitQueued = false;
      for (const [slideId, textId] of [
        ['present-question-slide', 'present-question-text'],
        ['present-answer-slide', 'present-answer-slide-text'],
      ]) {
        const slideEl = el(slideId);
        if (slideEl.classList.contains('hidden')) continue;
        const textEl = el(textId);
        textEl.style.fontSize = '';
        slideEl.classList.remove('overflowing');
        fitToStage(slideEl, textEl);
      }
    });
  }
  window.addEventListener('resize', queueRefit);

  window.qbReady = true;
}());
