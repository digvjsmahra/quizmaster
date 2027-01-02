# SPEC — Quiz Buzzer App

A real-time, Jeopardy-style buzzer and quiz-presentation platform. One host (the "QM") runs a live quiz for ~10 players over Zoom: uploads quiz content, presents questions from a shared window, takes buzzes, and scores from a control center.

This is the source of truth for current system behavior. `CLAUDE.md` covers how to build it.

---

## 1. Goal & shape

One QM runs a single live quiz for ~10 players, entirely from the app — no PowerPoint, no tab-switching. Quiz content (questions, answers, media) is uploaded per room before the quiz starts and lives only in the app, presented via a read-only presentation view the QM screen-shares. Player phones do three things in sequence: join, buzz, show queue position. The QM has the only rich interface.

Players join via a **shared permalink** (`/play/<code>`) or by entering a 4-character room code on the landing page, then enter a name. First-time visitors meet the product on a separate **public landing page** — a static site (§11) that explains what it is and hands off to the app by URL. The QM works from `/host/<join_code>/<host_token>` and, for the audience-facing screen-share, `/present/<join_code>/<host_token>`.

The buzzer is **open-queue, FIFO**: buzzes accumulate in server-arrival order until the QM freezes or resets. The queue is **advisory** — the QM uses it to decide who to call on, but all scoring happens on the scorecard grid, never from the queue.

Scoring is **host-driven, split-value**: for each question the QM enters per-player award amounts. Awards may be decimal or negative and need not sum to the question's face value.

## 2. Scope

### In scope
- Landing page (`/`): players enter a 4-character room code + name to join, or a host creates a new room. Multiple rooms run simultaneously, each with its own in-memory state and per-room host token.
- Join by code or shared permalink (`/play/<code>`, code pre-filled). Code input is OTP-style (auto-advance, auto-uppercase, paste support). Invalid codes show a human-legible inline error, never a 404 page — including a `/play/<code>` for a room that doesn't exist (a stale permalink, or a mistyped code from the public landing page): it renders the join page with the code kept and the "No room found" error already showing (HTTP status still 404).
- **Public landing page** (`site/`, a separate static site): what the app is, why it beats the usual setup (no slide deck to build, no score spreadsheet on the side), how it works, the two ways to play (one shared screen, or screen-shared over a video call), the post-game summary (score chart and buzzer stats), a short FAQ. A code box hands off to the app's `/play/<CODE>` (the app validates it and asks for the name); "Host a quiz" posts to the app's `/rooms`. It owns no game state and never talks to the app beyond those two navigations. Like the app it follows the OS colour scheme, with its own header theme toggle (the same sun/moon button as the control center, saved per browser); its screenshots switch with it.
- Host control center (`/host/<join_code>/<host_token>`) — obscurity, not auth. Shows the join link/code, joined players, and (once uploaded) the scorecard board.
- Presentation view (`/present/<join_code>/<host_token>`) — read-only, socket-driven, meant for screen-share; not linked from any player-reachable page.
- Summary view (`/summary/<join_code>/<host_token>`) — read-only, socket-driven: final standings plus buzzer stats derived from the event log. Meant for the end of the quiz, but carries no "quiz ended" state and is live throughout.
- ~10 concurrent players, WebSocket-based buzzing, server-arrival FIFO.
- **Lobby → live phase gate**: QM clicks "Start quiz" to snapshot the roster and open buzzing.
- **Mandatory per-room quiz upload**: a `.zip` bundle of `quiz.xlsx` + optional `media/`, validated at upload time. No upload → no board → no start. A first-time QM can load the sample quiz in one click instead ("Try sample quiz", §10).
- **Question lifecycle**: reveal → answer-reveal → score/close, with reopen-to-correct and cancel. Drives both the control center's scoring panel and the presentation view.
- Host scorecard: per-board Jeopardy-style grids with split-value scoring, board and cumulative totals, board navigation (locked while a question is live).
- Host queue controls: view live ordered queue, freeze, reset.
- Host can add a player to the roster after Start, and remove a lobby entry (pre-Start) or a roster member (post-Start, discarding their scores).
- **Persistent player identity**: a rejoin token lets a device silently resume its buzz identity across reconnects.
- In-memory state only; mobile-responsive player UI.
- **Light and dark appearance** on every page. A page follows the device's OS setting. A board look (below) is the exception: whatever wears it, the presentation view and parts of the host page (§10), takes its colours whatever the theme. The control center's header has a theme toggle — one icon button showing the current theme (sun or moon) — that flips it for that browser, including that browser's summary window, which follows the change live. Flipping back to the theme the OS already uses clears the override, so the page follows the OS again. Per-browser (`localStorage` `qb_theme`), never room state. The player's BUZZ button looks the same in both.
- **Board look**: the QM picks how the presentation view looks — Standard, Game show, Celebration, Travel, Food, Halloween or Diwali — from thumbnails in the lobby's Preview step, which shows the board in that look, or after Start from "Change look" above the board. The live host page wears it too. It belongs to the room and can change at any time (§8).
- Public deployment as a single always-on host.

### Out of scope
- Auth of any kind. `/host/<join_code>/<host_token>` and `/present/<join_code>/<host_token>` are obscurity only.
- Persistence or a database.
- In-app quiz authoring — content is authored offline and uploaded as a bundle.
- Pushing questions, answers, or scores to players; any player-facing board.
- Undo/redo (re-clicking a cell and re-submitting is the correction mechanism for scores; `question_cancel` is a separate pre-score reveal-undo, not a scoring undo).
- Player presence indicators beyond the "Players buzzed" / "Others" sections.
- Cross-device reconnection matching — a rejoin token lives in one browser; a different device is always a new buzz identity.
- Audio/video media in questions/answers (images only).
- Bulk player removal — one at a time.

## 3. Tech stack

- **Backend:** Python 3.11+, Flask, Flask-SocketIO, eventlet (pinned), gunicorn, `openpyxl`.
- **Frontend:** server-rendered HTML + vanilla JS, no build step. The Socket.IO client is vendored into `static/js/socket.io.min.js` and served from our own origin — no third-party CDN at runtime.
- **Content:** per-room uploaded `.zip` bundle (`quiz.xlsx` + optional `media/`), held in memory plus an ephemeral temp-dir for media.
- **State:** in-memory Python objects. No DB, no cache.

## 4. Architecture

Single Flask process: landing page + player page + host control center + presentation view + Socket.IO endpoint. Must run as **one worker** — state is in-process and unshared.

```
Player phones ──WebSocket──┐
                           ├──► Flask + Flask-SocketIO ──► In-memory Game state
Host browser  ──WebSocket──┤          │                    (phase, roster, queue,
Presentation  ──WebSocket──┘          │                     scores, quiz content)
                                      └── reads ─► per-room uploaded bundle
                                                   (quiz.xlsx + media/, in a
                                                   room-scoped temp dir)
```

Socket.IO rooms: players in a shared player room; host in a `host` room; presentation in a `presentation` room; summary in a `summary` room — all per join_code.

**Content boundary:** question, answer, and media content may only be served on host-secret or presentation-secret routes and emitted to host/presentation sockets. A question, answer, or media URL reaching a player payload or a player-reachable route is a bug. Player sockets receive only join state and queue — nothing about quiz content, ever.

## 5. Data model

Conceptual shape; implementer may use dataclasses.

```
rooms: dict[join_code → RoomEntry]        # one entry per active room; join_code
                                           # is also embedded in /play/<code>

RoomEntry
  game: Game
  host_token: str                         # server-generated per room, forms
                                           # /host/<join_code>/<host_token> and
                                           # /present/<join_code>/<host_token>

Game
  phase: "lobby" | "live"
  players: dict[player_id → Player]       # all identities: real + virtual
  roster: list[player_id]                 # scorecard rows; snapshotted at Start, extendable
  queue: list[BuzzEntry]                  # ordered by server arrival
  queue_locked: bool
  scores: dict[player_id → dict[question_id → float]]   # host-entered; stored verbatim
  closed_questions: set[question_id]
  live_question: LiveQuestion | None      # current reveal-state-machine position
  boards: dict[board_name → list[Question]]              # from the uploaded bundle
  current_board_index: int
  bundle_name: str | None                 # uploaded bundle's file name (base name only), for display in the control center
  look: str                               # the room's board look (§8), worn by the presentation view and the host page; "standard" for a new room
  event_log: list[LogEvent]               # append-only record of play (below)

Player:    id, name, connected, joined_at, virtual, rejoin_token
BuzzEntry: player_id, received_at         # monotonic server timestamp
Question:  id, board, category, value, question, answer, question_media, answer_media
           # id = f"{board}:{category}:{value}"
LogEvent:  seq, at, type, question_id, player_id, player_name, data
```

### Two-tier identity

**Buzz identity** (`virtual=False`) — any player who joined via URL or room code. Has a live socket, can buzz, appears in the player-facing "Players buzzed" / "Others" sections. Auto-snapshotted into the roster at Start.

**Host-added entry** (`virtual=True`) — created by the host via "Add to scorecard" after Start. Scorecard row only; no socket, never shown on player phones, never handed a rejoin token.

On the *same* device, a reconnect silently resumes the same buzz identity via a rejoin token — no new identity, no host bridging needed (§10 "Reconnection"). A player joining from a device with no valid token (a different device, or cleared storage) becomes a new buzz identity; the host bridges them to their roster row when scoring. Duplicate names are allowed — the host is trusted to manage this consciously.

### Cell states

| State | Condition | Display |
|-------|-----------|---------|
| **Unplayed** | Not in `closed_questions` | Face value (clickable) |
| **Awarded** | In `closed_questions`, at least one score entry | Player name(s) + amount(s); **green** if any entry is positive, **red** if a negative entry exists and none is positive |
| **Passed** | In `closed_questions`, zero score entries | "Passed" (grey) |

A category with no question for one of its board's values has no cell there: the board leaves the place empty, with no tile to click, and the tiles around it keep their places.

Awarded applies to any closed question with entries, including negative-only. Passed is strictly zero attempts — a wrong answer is still an entry. An explicit `0` entry counts as neither positive nor negative — a cell with only zero entries stays green/neutral; a real negative plus a zero is still red, since the zero doesn't cancel the penalty. `0` entries are rare in practice, since a blank scoring row is skipped and produces no entry at all — a host has to type `0` explicitly. The color is computed once server-side (`Game._cell_state`) as a `negative_only: bool`, so both the host board and the presentation board derive the same color from the same source.

### Event log

`scores` records what the final numbers are, not how they were reached: it is unordered, and
`queue` is wiped every time a question closes. The event log is the in-memory, append-only
record of the play itself — the order questions were actually played in, and every buzz with
its timing. Like all other state it lives only in the process and dies with the room.

| `type` | when | `data` |
|--------|------|--------|
| `question_reveal` | a question is revealed, fresh or reopened | `reviewing: bool` |
| `answer_reveal` | the answer is revealed | — |
| `buzz` | a buzz is accepted into the queue | `position: int` (1-based) |
| `question_submit` | scores are saved and the question closes | `scores: {player_id: value}` as stored |
| `question_cancel` | a live question is dismissed without scoring | — |
| `queue_freeze` | the QM freezes the queue | — |
| `queue_reset` | the QM **manually** resets the queue | — |

- `seq` is 1-based and strictly increasing within a room; `at` is a monotonic server
  timestamp on the same clock as `BuzzEntry.received_at`, so a buzz latency is a plain
  subtraction. Nothing in the log is wall-clock.
- `question_id` is the question live at the time, or `null` — a buzz in the dead period
  between questions carries no question.
- `player_name` is **snapshotted at log time**, because `host:roster_remove` deletes the
  `Player` record outright and the log has to stay readable afterwards.
- **Only a QM-initiated `queue_reset` is logged.** `question_submit` and `question_cancel`
  also clear the queue, but that is bookkeeping, not an act of the QM discarding a queue —
  and the distinction is load-bearing, since a logged reset marks the point where buzzing
  reopened on a question.
- The log is never rewritten. A re-submitted correction appends a second `question_submit`
  for the same question rather than amending the first; readers take the latest.
- Rejected buzzes (queue locked, already queued, unknown player) are not logged — the log
  records what happened, not what was attempted.

## 6. Quiz content: bundle format

**Format: a single `.zip`** containing:

```
bundle.zip
  quiz.xlsx        # any single .xlsx file — name is not fixed (see below); exactly one sheet is read (the first)
  media/           # optional; image files referenced by the sheet
    biopics_30a.jpg
    iconic_10.png
    ...
```

The parser also accepts this same content nested one level under a single wrapper folder — the shape produced by zipping a *folder* (rather than its contents) via macOS Finder's "Compress" command, the most natural non-technical workflow. Finder also drops a `__MACOSX/` sidecar tree of AppleDouble files and stray `.DS_Store` entries alongside the real content; both are ignored wherever they appear. Deeper nesting than one wrapper folder is not supported.

**The workbook's filename is not fixed.** Any single `.xlsx` file in the bundle is accepted, whatever it's named — a QM exporting from Google Sheets gets a file named after the sheet's title (e.g. `My Trivia Night.xlsx`), not `quiz.xlsx`, and requiring an exact name added friction for no real benefit. Zero `.xlsx` files in the bundle is an error; two or more is also always an error (listing the filenames found) — no attempt is made to guess intent by preferring one literally named `quiz.xlsx` among several, since that's more surprising than just asking the QM to keep one. The `media/` folder name *is* still fixed (matched case-insensitively).

**`quiz.xlsx` — long format, one row per question.** Header row required (column names below; a header cell that's a close spelling/spacing variant of a required name — e.g. `question media` instead of `question_media` — is silently treated as that column, no error; anything looser, like `points` typed instead of `value`, is not guessed at and is instead surfaced as a missing-column error alongside the column names actually found, so the QM can spot the mismatch themselves):

| column | required | notes |
|--------|----------|-------|
| `board` | yes | Board/round name. Multiple boards per file supported. |
| `category` | yes | Category within the board. |
| `value` | yes | Positive integer. `+value` correct / `−value` incorrect (tile label and quick-fill default). |
| `question` | see note | Question text. May be empty **only if** `question_media` is set. |
| `answer` | yes | Answer text (revealed on `answer_reveal`). |
| `question_media` | no | Comma-separated filenames relative to `media/` (e.g. `biopics_30a,biopics_30b`), matched by **base name only** — see below. One flat `media/` folder for the whole bundle — no per-question subfolders, so QM authoring overhead doesn't grow with image count. A **blank** cell means no media — a non-blank placeholder (e.g. `NA`, `-`) is validated as a literal filename and errors if not found in `media/`. |
| `answer_media` | no | Comma-separated filenames, same rules as `question_media`. Independent of it — a question and its answer may each carry their own image, neither, or both. |

- `(board, category, value)` must be unique → forms `question_id`.
- Row order in the file defines display order of boards and categories.
- **Media filenames are matched by base name only, extension ignored on both sides.** A cell can reference `poster` or `poster.png` interchangeably; the actual file in `media/` can be named `poster` or `poster.png` (or even `poster.jpg`) — whatever's on either side, only the part before the first `.` is compared, case-sensitively. The real image format is never taken from a claimed extension — it's detected from the file's content (magic-byte sniffing: png / jpeg / gif / webp). This means a file named `poster.png` that's actually a JPEG still works fine; the app doesn't care what anyone called it, only what it actually is. If `media/` contains two files whose base names collide once extensions are stripped (e.g. `poster.png` and `poster.jpg` together), that's a validation error — the QM keeps one, no attempt is made to guess which was meant.

**Validation (fail loudly, at upload time, in the browser):**
- The whole file is validated in a single pass — every row's errors are collected and reported together, not just the first bad row. This holds even when a required column is entirely missing, or `media/` has a base-name collision: each is reported once as a bundle-level error, but row-level checks that don't depend on it (other media filenames, duplicate detection) still run, so a QM sees everything wrong in one upload rather than fixing issues one category at a time across repeated attempts.
- Structural errors reported per row with row number and reason: missing required field, non-numeric value, duplicate `question_id`, empty question+media pair, a media reference matching no file, or matching a file whose content isn't a recognized image format.
- Every filename in `question_media`/`answer_media` (split on comma, trimmed) must resolve to exactly one file in `media/` by base name → error if not found, or if the base name is ambiguous (collision).
- Files in `media/` referenced by no row → warning (not an error).
- A category that lacks a value used elsewhere on the same board → warning, one per category: "Board 1: Capitals has no 30-point question", or "Board 1: Capitals has no questions for 30, 40 and 50 points". Uneven categories are allowed, but a gap is often a forgotten row. Given only when the file has no errors. If the QM starts anyway, the board leaves those places empty (§5).
- Error messages avoid internal vocabulary (no raw `question_id`, no internal folder-path references) and are actionable, not just descriptive — e.g. a missing required column lists the columns actually found in the file so a semantic mismatch (`points` typed instead of `value`) is visible even when it can't be silently auto-corrected.
- Nothing is half-loaded: any error rejects the whole upload; the QM fixes and re-uploads. Warnings alone don't block — the control center says so explicitly, since it's not obvious from a plain warning message that it's safe to proceed.
- The control center visually separates errors (blocking) from warnings (non-blocking) as two distinct boxes rather than one undifferentiated list, so "must fix" vs. "can proceed anyway" doesn't require reading closely. A long list scrolls within its own bounded box rather than growing the page indefinitely.

**Dependency note:** `openpyxl` — XLSX is the QM's native authoring output (Google Sheets → Download as .xlsx) and avoids CSV's Unicode/quoting fragility with non-Latin text. XLSX only — no CSV parser, no Google Sheets integration.

**Media storage/serving:** extracted media is held in a temp dir scoped to the room, wiped on restart, and served only via a host-secret route (`/media/<join_code>/<host_token>/<filename>`). The route serves the exact resolved filename from upload — extension-less on disk if that's how it arrived — and sets `Content-Type` from the same content-sniffed format, not the filename. Media URLs are emitted only to host-secret and presentation-secret sockets.

**Upload gating:** upload is per-room — each room's bundle is that room's own quiz content, stored on that room's `Game` instance. Simultaneous rooms can run different quizzes. Re-upload is lobby-only; once live, a further upload to the same room is rejected — the only way to load a different bundle is a new room. This prevents a re-upload from silently orphaning scores tied to `question_id`s that no longer exist in a newly-uploaded board. "Try sample quiz" (§10) is an ordinary upload: the browser fetches the sample `.zip` the app serves and posts it here under the name "Sample quiz", so the same validation and gating apply.

## 7. Question lifecycle

Cell states extend the three-state model above with a live, in-flight machine:

```
Unplayed ──(host:question_reveal)──► Revealed ──(host:answer_reveal)──► AnswerShown
   ▲                                    │                                   │
   └────────(host:question_cancel)──────┴───────────────────────────────────┘
                                                                            │
                                                        (score + close, atomic)
                                                                            ▼
                                                                  Awarded / Passed ──┐
                                                                            ▲        │ host:question_reveal
                                                                            │        │ (reopen — question +
                                                    score + close, atomic   │        │  answer shown together)
                                                    (resubmit) ─────────────┤        ▼
                                                                            └── Reviewing
                                                                                 │
                                                              host:question_cancel
                                                              (back to Awarded/Passed, unchanged)
```

- **Reveal** (`host:question_reveal { question_id }`): question (text and/or image) appears on the presentation view. Rejected if a *different* question is currently Revealed/AnswerShown/under review — one live question at a time. Reveal does not touch the queue.
  - On an **Unplayed** question: question appears first; the answer only appears after a separate `answer_reveal`.
  - On an already-**closed** (Awarded/Passed) question: `host:question_reveal` doubles as **reopen** — the only mechanism for post-close score correction. Question *and* answer appear together immediately (neither is new information). The presentation view marks this **reviewing**, distinct from a fresh reveal, so players don't mistake it for a new question; the board tile stays visibly closed throughout.
- **Answer reveal** (`host:answer_reveal`): answer appears on the presentation view. Allowed only from Revealed — not needed when reopening a closed question, since the answer is already showing.
- **Cancel** (`host:question_cancel`): allowed from Revealed, AnswerShown, or a reopened/under-review question. Clears the presentation view. Writes no score entries and changes no scores. A fresh reveal being cancelled returns to Unplayed; a reopened correction being dismissed without resubmitting returns to its existing Awarded/Passed, unchanged — a closed question can never fall back to Unplayed.
- **Score + close**: scoring lives inside the reveal flow — the scoring panel (same split-value semantics as always) sits in the reveal modal on the control center, covering only the board (the sidebar — queue freeze/reset, totals, add-player — stays usable throughout). Submitting scores closes the question atomically → Awarded or Passed, tile grays on both views, presentation returns to the board. Works identically whether this is the first close or a reopened correction's resubmit — `question_submit` already overwrites atomically. `question_submit` is rejected unless the question is currently live *and* answer-shown — score+close only ever originates from AnswerShown or Reviewing, never directly from Revealed.
- **Board navigation is locked while a question is live** (Revealed, AnswerShown, or Reviewing) — the QM must cancel or close the question before switching boards. This keeps the presentation view's board unambiguous: it's always derivable from wherever `live_question` is.
- Manual queue freeze/reset controls remain as overrides (e.g. freeze after a first-buzz burst mid-question).

**Queue lifecycle:** `question_submit` (score+close) and `question_cancel` both clear the queue and unlock it — the same clear-and-unlock operation manual `host:queue_reset` performs. `question_reveal` doesn't touch the queue at all, since it's already open and empty by the time a reveal happens. A player buzzing in the dead period between one question's close and the next reveal will appear (incorrectly) queued once the next question is revealed — an accepted trade-off, mitigated the same way any stray buzz is, via the QM's manual freeze/reset controls. The queue stays advisory and host-corrected, not automatically enforced.

**Answer visibility:** the QM sees the answer in the control center from the moment of Reveal (private judging aid, including any `answer_media` once `answer` is present). The presentation view shows it only after `answer_reveal`. Player sockets never see it.

## 8. Read-only views

Two socket-driven pages behind the same per-room host token, each opened by the QM in its own
window from a plain text link in the control-center header ("Open presentation view", "Open summary"). Neither accepts any input, and neither
is linked from a player-reachable page.

### Presentation view

- Route: `/present/<join_code>/<host_token>` (same per-room host token as the control center). Not linked from any player-reachable page. Opened manually by the QM (a plain link in the control center header) — not auto-opened on Start, so there's time to set up Zoom screen-share calmly beforehand; opening it at any point bootstraps full current state, so there's no wrong moment to open it.
- Read-only, socket-driven; the QM never interacts with it. Intended use: a second browser window on the QM's screen, and *that window* (not the full screen) is what's shared on Zoom.
- **Layout: a fixed-shape stage plus a persistent sidebar.** The stage is one fixed-aspect-ratio box (16:9) — its shape never changes with what's on it, though it scales with the window (see **Sizing** below) — showing exactly one of:
  - *Board slide* (resting state, nothing live): the board grid with live tile states (unplayed / awarded-with-names, green or red / passed), and an empty space where a category has no question for a value.
  - *Question slide* (something's live): the question (text + image). Once `answer_reveal` fires, the answer appears one of two ways:
    - **Inline:** if the answer has no `answer_media` and its content fits in the stage alongside the question, it fades in below the question in the same box, via a CSS transition — not a hard cut or a full slide swap.
    - **Dedicated answer slide:** if the answer has its own `answer_media`, or its content wouldn't fit in the stage, the presentation view instead advances to a full-stage answer slide — the question and its own media don't persist onto it, since neither is new information once the answer has taken over. This applies identically to a fresh reveal or a reopened `reviewing` question. The choice is fully automatic — the presentation client decides at the moment `answer_shown` is reached; the QM never chooses or triggers it. The dedicated slide auto-shrinks its text to fit the stage (down to a minimum readable size); if it still doesn't fit, it becomes a top-anchored scrollable view rather than centering the overflow — centering would make content above the natural center unreachable by scrolling (`scrollTop` can't go negative).
    - Reopening a closed question (`reviewing`) renders straight into this same layout with question+answer already together, no phasing, marked with a "reviewing" badge.

    The board shown is always `live_question`'s board when something's live; otherwise it's whatever the QM last navigated to via the control center's board-select controls (`host:board_select`) — never both, never ambiguous, since board navigation is locked while a question is live (§7).
  - The stage never shows scoring controls or upload UI, and never shows an unrevealed answer.
  - Board grid updating on question close is how a closed question visually "grays out."
  - Sidebar (outside the stage, always visible, independent of whatever's on stage): running score totals (a live leaderboard) and the live buzz queue.
- **Sizing: everything scales with the window.** The board name, category titles, tiles, sidebar (totals and queue), question and answer text, and the padding between them are all sized as a share of the window, never in fixed pixels, so the view takes the same proportion of a laptop or a TV — a TV usually reports the same pixel size as a laptop, so fixed sizes came out unreadable from across a room. Each size has a small pixel floor so a small window is never smaller than before, and no upper cap. The lobby's preview (§10) is the same markup and styles in a small 16:9 frame, sized as a share of that frame with the floors off; the live host page's board uses them too, in a frame sized to the window. The board fills the stage: tile rows share its height and columns share its width, so a long category title wraps rather than pushing columns off the stage. Shrink-to-fit's minimum size scales the same way, and when the window is resized (dragged onto a TV, made full screen) the visible question or answer re-fits; the inline-vs-dedicated answer choice stays as it was made at reveal. There is no manual size control.
- **Board look.** How this view is styled (the host page wears it too, §10), picked by the QM and stored with the room, so it survives reloads, a replaced quiz and a change of device, and dies with the room like all other state. The page is served in the room's look, and a change reaches every open presentation window at once without redrawing what's on stage. Each look has one palette whatever the light/dark theme. A look never shows wording of its own: the heading is always the board's position and name from the bundle.
  - *Standard* (every new room): near-black ink with brass category headers, ivory numbers and a row of stage footlights along the bottom.
  - *Game show*: a theatre stage — red velvet curtains at both sides, a pleated valance with a brass hem, a wooden stage with footlights, cream headers and gold numbers on plum. The board name sits on a brass-edged plate that grows with it.
  - *Celebration*: a party scene for any event, never a specific one — teal with blush headers and cream tiles, bunting, balloons, gifts and party poppers. A roughly two-second confetti burst plays when a tile on show gets its first positive score, including when a closed question is reopened and corrected to one — not for a pass, a negative or zero score, a cancelled question or a change to a tile that already has a positive score, not on opening the view, reconnecting or changing board, and never when the device asks for reduced motion.
  - *Travel*: a warm sky with a low sun, mountains, monuments and a beach — category headers are luggage tags, alternating teal and terracotta by column.
  - *Food*: a table seen from above — pale blue gingham, yellow headers, bowls and ingredients around the edges.
  - *Halloween*: a night sky fading to orange — orange headers, amber numbers on purple, a full moon, bats and bare branches, and a haunted house, fence, cat and glowing pumpkins along the bottom.
  - *Diwali*: a calm dusk sky from purple to rose — soft gold headers, cream tiles, a row of lit diyas on a ledge and rangoli in the bottom corners. Four fireworks rise from the diyas one after another, open and fade within about two seconds, on the same rules as Celebration's confetti.
  - In every look: awarded, negative and passed tiles are green, red and grey, tuned so they stay distinct from that look's own colours. The board sits straight on the backdrop; a question or answer gets a plain panel with nothing behind the words, edged in brass or orange in the three dark looks (Standard, Game show, Halloween) so it stands out from the backdrop. Where a long board name reaches artwork, it gets a backing in the backdrop's colour. A text-only question, a dividing line and its inline answer share one left edge; with a picture, everything centres on it. Apart from Celebration's confetti and Diwali's fireworks nothing moves, since constant motion degrades over a video call.
  - **Artwork** is static and stays at the window's edges, mostly in a strip kept clear below the stage. The pieces are anchored to the edges and sized from the largest 16:9 box that fits the window, so an odd-shaped window spaces them out rather than stretching or overlapping them. It is hidden where the view stacks into one column (900px and narrower). A long totals list or queue runs over it; the cards are always in front.
- The host's control-center reveal modal shows the same content (question/answer text + media) as a private judging aid — it's never a fixed-size stage, so it has no slide-swap behavior; it just shows everything inline.

### Summary view

- Route: `/summary/<join_code>/<host_token>`. Read-only, socket-driven, and — like the
  presentation view — bootstraps full current state whenever it's opened, so there's no wrong
  moment to open it.
- **There is no "quiz ended" phase.** `phase` remains `lobby | live`; the summary is a page,
  not a state. Its intended use is after the last question, but it is live throughout and a
  window left open keeps updating as questions close. The QM decides when the quiz is over by
  closing the laptop, not by clicking anything.
- Shows **final standings** — every roster member by cumulative total, highest first. Read
  from `scores`, never from the event log: this is the number that has to agree with the
  scorecard, so it comes from where the scorecard gets it.
- Shows a **cumulative score chart** — one line per roster member, x-axis the questions in
  the order they were actually *played* (not board order), each line starting at zero. Host-added
  (`virtual=True`) entries are included here, unlike the buzz table: they score like anyone else.
  A re-scored question **amends its own point** and shifts the rest of that line, rather than
  appending a new point at the end — the chart shows the game as it now stands, and a correction
  is a fix to the record, not an event in the game. Each line's last point therefore always
  equals that player's standings total.
- The chart is hand-rolled inline SVG. No charting library, for the same reason there is no CDN
  (§11): every asset a page needs is served from our own origin. It ships a hover crosshair with
  a per-question tooltip, an always-present legend, direct end-of-line labels, and a
  "Show as table" view of the same numbers — three of the eight categorical hues fall below 3:1
  against the card surface, so identity never rests on colour alone. In dark mode the series use
  the same eight hues stepped for the dark surface, validated against it as a set (never the
  light hues auto-flipped).
- Shows **buzzer stats** — per player: buzz count against the number of closed questions,
  average and median time-to-buzz, and average queue position. Every average divides by that
  player's *own* buzzes, never by the question count, so a player who buzzed three times and
  was first each time averages position 1.0. Players who never buzzed still get a row, with
  `—` in the derived columns.
- **Its rows are buzz identities, not roster members** — the two are separate tracks (§5), and
  this table belongs to the buzzing one. Every `virtual=False` player gets a row: anyone who
  joined with the link or the room code, *including a post-Start joiner who is not on the
  scorecard at all*. Host-added (`virtual=True`) entries never appear, because they have no
  socket and can never buzz — not because of anything about the roster. So the same person can
  legitimately appear once here under the name they typed on their phone and once in the
  standings under the label the QM gave their scorecard row; those are two `Player` records and
  the cards are showing different things. Within this table it is one row per buzz identity —
  the exception being someone who joined from two devices, which is two identities by design
  (§5), each holding part of their buzzes.

**Which buzzes count** (derived from the event log, §5):

- A question contributes only if it **closed via `question_submit`**. A cancelled question was
  never played, so its buzzes are not reaction times to anything; a reopened
  (`reviewing`) question doesn't start a new measurement, since its answer is already known;
  and a question still live when the summary is read hasn't closed yet.
- Within a closed question, a QM-initiated `queue_reset` **discards everything before it** and
  restarts the clock. Only the final sub-round counts, timed from whatever opened it — the
  reveal, or that last reset. This is what makes the common "someone buzzed by accident,
  reset it" correction actually erase the misfire instead of recording it as a fast buzz,
  and it means a player who buzzed both before and after a reset is counted once.
- A frozen interval can never sit inside a counted measurement: once the queue is frozen no
  buzz is accepted, and the only way back to an open queue is a reset, which starts a fresh
  sub-round. So no reported time includes a period in which the player couldn't act.
- A buzz in the dead period between questions belongs to no question and is excluded.

## 9. Socket.IO protocol

### Client → server

| event | sender | payload | effect |
|-------|--------|---------|--------|
| `player:join` | player | `{ name }` | Register buzz identity; ack with `player_id` + `phase` + `rejoin_token`, or reject (empty name). |
| `player:rejoin` | player | `{ room_id, token }` | Resume an existing buzz identity by rejoin token; same ack/reject shape as `player:join`, including the same live-phase `state:queue` catch-up emit and `state:players` broadcasts. An unknown/expired/foreign token gets `player:rejected`, same shape as a rejected `player:join`. |
| `player:buzz` | player | `{}` | If live, queue open, not already queued: append by arrival time. |
| `host:join` | host | `{}` | Register host socket; receive full game state. |
| `host:start_quiz` | host | `{}` | `lobby → live`; snapshot roster from current players; open buzzing. Rejected without a valid uploaded bundle. |
| `host:roster_add` | host | `{ name }` | Add a player to the roster after Start. Creates a standalone roster entry — the server assigns a new `player_id`, with no link to any buzz identity; the host bridges the mapping mentally. |
| `host:player_remove` | host | `{ player_id }` | Remove a lobby entry before Start; rejected once live. A plain delete — nothing to reconcile pre-Start (no roster entry, no scores, no queue entry can exist yet). Not reachable for host-added (`virtual=True`) entries, since those only exist post-Start. |
| `host:roster_remove` | host | `{ player_id }` | Remove a roster member (real or virtual) after Start, deleting their roster row, their score entries, and their `Player` record outright; rejected before Start. A genuine, no-undo data-loss action — distinct from the "no undo/redo" rule below, which is about correcting a score value, not removing a player wholesale. |
| `host:queue_freeze` | host | `{}` | Set `queue_locked = true`. |
| `host:queue_reset` | host | `{}` | Clear queue; set `queue_locked = false`. |
| `host:question_submit` | host | `{ question_id, scores: { player_id: value, … } }` | Save all award values and mark question closed. Empty `scores` → Passed. Re-submitting overwrites. Rejected unless the question is currently live and answer-shown (§7). |
| `host:question_reveal` | host | `{ question_id }` | Reveal a question, or reopen a closed one for correction (§7). |
| `host:answer_reveal` | host | `{}` | Reveal the answer of the currently-revealed question (§7). |
| `host:question_cancel` | host | `{}` | Clear the live question without scoring (§7). |
| `host:board_select` | host | `{ board_index }` | Change which board the control center/presentation view shows when nothing's live. Rejected if a question is currently live or the index is out of range. |
| `host:look_select` | host | `{ look }` | Set the room's board look (§8). Allowed in lobby and live, including while a question is live. Rejected if the look is unknown. |
| `summary:join` | summary | `{ room_id }` | Register the summary socket; receive current `state:summary`. |

### Server → client

| event | audience | payload |
|-------|----------|---------|
| `state:phase` | all | `{ phase }` |
| `state:queue` | all | `{ queue: [{player_id, name, delta_ms}], locked }` — `delta_ms` is ms since first buzz (first entry = 0) |
| `state:scores` | host | `{ grid, board_totals, cumulative_totals, closed, bundle_name }` — `bundle_name` is the loaded bundle's file name (or `null`), so the control center can name the quiz after a reload or in a second tab; `grid` cells include `question`/`answer`/`question_media`/`answer_media` (host-only) and, for Awarded cells, `negative_only` |
| `state:players` | players | `{ players: [{player_id, name}] }` — all connected non-virtual players; broadcast on join, rejoin, disconnect and removal |
| `state:players` | host | `{ players: [{player_id, name, connected}] }` — every lobby entry, connected or not (exactly who Start will snapshot); same broadcast points. Also bootstrapped as `lobby_players` in `state:full`. |
| `state:live_question` | host | `{ live_question: {question_id, board, category, value, question, answer, question_media, answer_media, status, reviewing} \| null }` — the QM's private judging aid; `answer`/`answer_media` are always included once `live_question` is set, regardless of presentation-facing phasing |
| `state:presentation` | presentation | `{ board_name, board_index, board_count, board, totals, live_question }` — `board` is a redacted grid (`value`/`state`/`entries` per cell, `entries` including `negative_only` — no `question`/`answer`/media). `live_question` mirrors `state:live_question`'s shape minus `board`/`category`/`value`, with `answer`/`answer_media` included **only** when `status == "answer_shown"`. No `queue` field — the presentation room receives `state:queue` directly instead, since queue entries never carry question/answer content. |
| `state:look` | host, presentation | `{ look }` — the room's board look; broadcast on `host:look_select` and sent to a socket on `host:join` / `present:join`. Separate from `state:presentation` so a look change never redraws a live question or replays its answer fade. |
| `player:accepted` | one player | `{ player_id, phase, rejoin_token }` |
| `player:rejected` | one player | `{ reason }` |
| `player:removed` | one player | `{}` — sent just before the server force-disconnects a removed player (lobby or post-Start roster removal) |
| `state:summary` | summary | `{ standings: [{player_id, name, total}], buzz_stats: [{player_id, name, buzz_count, closed_count, avg_ms, median_ms, avg_position}], timeline: { questions: [{question_id, label, board}], series: [{player_id, name, points}] } }` — re-emitted whenever a question closes or the roster changes. Derived figures are `null` for a player with no counted buzzes. No question, answer, or media content. |
| `error` | any | `{ message, context }` |

`state:scores` and `state:live_question` are host-only. `state:presentation` is presentation-room-only. `state:summary` is summary-room-only. `state:players` goes to both rooms with different payloads: players get the connected-only list driving the phone's "Others" section; the host gets the full lobby list with a `connected` flag, driving "Players joined". Phones never see disconnected players.

## 10. User flows

### Host flow

1. QM opens `/host/<join_code>/<host_token>` → **lobby**: player join link/code visible, players can join and appear in the lobby as chips, newest last. A player whose connection drops stays listed — Start still adds them — but dimmed, and un-dims on rejoin; they can still be removed. The lobby uses the same two columns as the live view — content on the left, people on the right — but is a narrower page: it is capped at 1200px wide and centred, where the live view is capped at 1600px. The lobby is mostly a form and reads better narrow; the board the QM works from for the rest of the quiz uses the extra width, and the page widening at Start is accepted. The right column holds the join link/code ("Invite players"), a "Share your screen" card and the joined-players list. The middle card exists because a first-time QM can't tell which page is the one to share: "Open the presentation view, then share that tab on your call or cast it to a TV. Don't share this page. It shows the answers.", with a link to it. The column stays in view (sticky) while the left column scrolls, so the QM can see who's in at the moment of clicking Start. On Start, those cards give way to the live sidebar (queue, totals, add to scorecard) in the same place. On narrow screens the lobby is one column in the order upload card, join link/code and players, preview, Start card; the live view stacks its sidebar above the board. The lobby's three steps are upload, preview, start. Each is a numbered card in the left column holding its own action — "1 Upload quiz", "2 Preview", "3 Start quiz" — and a plain rail above both columns repeats the same three labels as a visual guide: it has no actions, is not navigation, and is not pinned. With no board loaded step 1 is current; once one is loaded step 1 is done (its badge becomes a check), step 2 is current and step 3 is ready — previewing is optional, so step 2 is never marked done. Players are deliberately not a step: the join link/code and players list are advice beside the steps, and never gate Start. On phones the rail shows every number but only the current step's label, so it stays on one line. Until a board is loaded the right column's cards are quiet (flat, no accent colour) so the upload card leads, though the link and code stay fully usable; once one is loaded they return to normal and the copy button takes an accent outline (never a fill). An empty players list reads "No one yet. Share the link or code, then start once everyone's in." — lobby copy nudges the QM to start once everyone's in, since late joiners must be added to the scorecard by hand.
2. **Mandatory upload step**: QM uploads the quiz bundle (§6) before the quiz can start. No upload → no board → no start. The upload card is headed "1 Upload quiz" and has two shapes. While the room has no board it shows: a dashed zone holding a filled "Choose quiz .zip" button (opens the file picker), the line "or drag it here", and one line saying what the bundle must be; then, under a "First time?" divider, "See how it works with the sample quiz. To make your own, download it, swap in your questions, zip it again and upload it here." with two outline buttons, "Try sample quiz" and "Download sample quiz". "Try sample quiz" loads the sample into the room as any upload would (§6). Trying it isn't an upload of the QM's own, so while the sample is the loaded quiz the help stays under the collapsed row: the divider reads "Ready to make your own?", the text "Download the sample quiz, swap in your own questions, zip it again, then choose Replace quiz", with the download button and "What goes in the zip"; "Try sample quiz" goes. The help goes once a file of the QM's own loads, not on a rejected one. The page knows the sample by the name the server sends ("Sample quiz"), so a reload or a second tab agrees, and a downloaded copy uploaded by hand counts as the QM's own. In the UI a bundle is always called a "quiz". "or drag it here" is shown only to devices with a fine pointer (CSS `hover`/`pointer` media, no device sniffing) — a phone cannot drag a file, so no drag or drop wording appears there. Once a board is loaded the heading's badge becomes a check and the card collapses to one row: the bundle's file name and "N boards · M questions" on the left, and an outline "Replace quiz" button on the right (a second upload replaces the loaded quiz). The file name comes from the server, so it is still there after a reload or in a second tab. After a successful replace the row adds "Replaced with <filename>" in the tab that did it; a first upload shows no extra message, since the row is the confirmation. In both shapes a file dragged onto the card uploads exactly as a picked one does (the server validates it; nothing is filtered in the browser), with "Drop to upload" (or, with a quiz loaded, "Drop to replace quiz") shown while it hovers, and a file dropped elsewhere on the page is ignored rather than opened. The full format details (file tree, rules) sit behind a "What goes in the zip" disclosure, shown until a quiz of the QM's own is loaded, and collapsed — it used to open by default for a first upload, but it filled the empty screen, and the one-line description plus the sample cover most first uploads. While a file is being checked the button shows a spinner and "Checking your quiz…" and further drops are ignored. If the file is rejected, the errors appear inside the card — above the button, or under the row when a quiz is already loaded — headed "We couldn't load <filename>", with "Your current quiz hasn't changed." added when one is loaded (the server never disturbs a loaded quiz, or its name, on a failed upload) — followed by the loader's error list and a pointer to the sample quiz; with no quiz loaded the button reads "Choose another .zip" until the next attempt. Warnings never block Start, so they collapse to one amber line under the row — "⚠ N warnings — you can still start" — and the board sits directly under the card. Expanded, they are grouped: unused media files show as "N media files aren't used by any question" followed by the file names, and any other warning, such as a category with no question for a value, is listed as the loader wrote it. The grouping is done in the browser over the loader's plain strings. Warnings come from the upload response, so they show only in the tab that uploaded and not after a reload. One filled button marks the next step: while the room has no board the upload button is filled and "Start quiz" is muted (still visible and clickable — it explains what's missing), with the caption "Upload a quiz to start"; once a board is loaded "Start quiz" is the filled one.
3. **Preview step:** a small, exact copy of the presentation view — board, totals and queue — in the room's look (§8), under a row of the seven looks as thumbnail buttons ("Choose a look · you can change it during the quiz"), the current one outlined. Choosing one applies at once, here and on every open presentation view. After Start the same row opens from "Change look" above the board (step 5). The page follows the server, so every tab agrees. Until a quiz is uploaded the preview holds a made-up board marked "Example board", so looks can be tried straight away; its tiles do nothing. On the quiz's own board a value with no question is an empty space (§5), here as on the live board. On successful upload the quiz's own board replaces it, with the players who have joined in the totals at 0, and the page scrolls to the card (only after an upload in that tab — never on reload or reconnect), so the QM can visually verify it before going live. Paging through every board is not required. Clicking a tile at this stage shows that question's text/answer/media, read-only — a pre-flight content check, not the §7 reveal mechanism: no state transition, no phase change, only available before Start. That panel opens over the board only, so the looks stay usable, and closes with its Close button, Esc or a click beside it. It shares one modal with the live reveal (§7); on opening, either way, the page scrolls the modal to the middle of the window, and the modal is never taller than the window — long content scrolls inside it. Re-renders of an already-open modal (e.g. answer reveal) don't scroll. **The board and anything that opens over it wear the look; the rest of the lobby stays neutral.**
4. **"Start quiz"** — a separate, deliberate second click (same lobby→live gate as always): roster freezes, buzzing opens. Players never see the board ahead of the QM. The button is the action of the third step card, "3 Start quiz", directly under the preview, so the board is on the way to it; the card is a muted placeholder until a board is loaded. It is not pinned: with a tall board on a small screen it can be below the fold, and the page's scroll to the board after an upload is what brings it back into view. (It was tried in a bar pinned to the bottom of the window and at the end of the rail; both kept it in view but left it detached from its step, and the host had to look for it.) The card carries the button's caption: "Upload a quiz to start" until a board is loaded; after that it states the consequence of the roster freeze using the joined-players count: "N players will go on the scorecard. Anyone who joins later must be added by hand." (or "No one has joined yet. …" at zero). The count is exactly who Start will add — the lobby list includes disconnected players, since the snapshot does too.
5. **The live page wears the look.** Under a header that stays neutral, the look's backdrop fills the page, and the board, buzz queue, totals, add to scorecard and question panel take its colours. The board is the presentation view's own, in a frame sized so the whole page fits a laptop window without scrolling; a tile with many names grows its row, and the board scrolls, rather than cutting names off. The artwork is slimmer than in the presentation view, so the tiles get the room, and leaves out the large pieces that would stand behind the sidebar (Celebration's balloons, Travel's sun, Food's fruit bowl, Halloween's moon). Above the board sit `[← Prev]`, the board's position and name, `[Next →]` and "Change look", which opens the seven looks. Picking one applies it and closes the menu. Esc or a click anywhere else only closes the menu: that click never reaches what is under it, since opening a tile would show its question to everyone. The looks can be changed while a question is live. An error from a question or board action shows between that row and the board, clear of the question panel.

   QM opens `/present/<join_code>/<host_token>` in a second window and shares that window on Zoom.
6. As players buzz, the live ordered queue appears in the sidebar. QM calls on the first. "Stop buzzing" freezes the queue (badge: "Buzzing stopped. Clear the queue to reopen."; the presentation view says "Buzzing stopped") and "Clear queue" resets it.
7. QM clicks a board cell to reveal it (§7); the question appears on the presentation view. Until then the panel labels the answer "Answer, only you can see it:". QM clicks "Reveal answer to players" when ready, then scores and clicks "Save scores and close" in the same panel (split-value scoring, `[+value]`/`[-value]` quick-fills, blank rows skipped). "Cancel question" (§7) asks first. The buttons stay pinned to the panel's foot while a long list of players scrolls, and Esc or a click beside the panel never closes a live question. Closing marks the tile Awarded or Passed on both views.
8. Re-clicking (reopening) any closed cell shows question+answer together immediately, marked "reviewing," with existing score values pre-filled; resubmitting overwrites.
9. Board navigation (`[← Prev]`/`[Next →]`) is available whenever no question is live; locked while one is.
10. **Totals** (sidebar, always visible): Board and Total columns, sorted by board score descending.
11. **Adding a late joiner:** the host types a name under "Add to scorecard" and clicks "+ Add" → the player appears immediately as a new roster row (Board 0, Total 0) and in every reveal modal opened from that point on. The host can re-open any closed cell to score them retroactively. Live-phase only.
12. **Removing a player:** pre-Start, a lobby entry can be removed outright (§9 `host:player_remove`). Post-Start, a roster member (real or host-added) can be removed, discarding their scores (§9 `host:roster_remove`). Each asks first, and the scorecard one says when scores will be deleted.
13. **Summary:** at the end (or at any point — it's live), the QM opens `/summary/<join_code>/<host_token>` from the header for final standings and buzzer stats (§8).

### Player flow

1. Open the shared link or enter the 4-char code on the landing page → **join screen**: name field + pre-filled code.
2. Lobby phase → **waiting screen**: "You're in!" and "Waiting for the host to start the quiz…"
3. Live phase → **buzzer screen**: one large 3D circular red buzz button. The screen is anchored to the top so the button never moves as the sections below it grow or shrink — a centred layout shifted it under players' thumbs on every queue change. Double-tap zoom is disabled on the player page, since players tap the buzzer repeatedly. The buzz fires the moment a finger lands on the button (not on release), and a press that starts on the button never scrolls the page — a click-based buzz was dropped whenever a fat or rolling press moved a few pixels, and the browser treated it as a scroll instead.
4. After buzzing → buzzer greys out (disabled) in place; **"Players buzzed"** section appears below showing the full ordered queue with timing badges (⚡ first, +X ms, +X.X s); own row bolded.
5. **"Others"** section shows all connected players not yet in the queue as chips; names move to "Players buzzed" in real time when they buzz.
6. If the host freezes the queue before the player buzzes → buzzer greys out with "Buzzing is stopped. Wait for the host.".
7. Host resets queue → buzzer re-activates, sections clear.

Late joiners (after Start) skip waiting and land directly on the buzzer, receiving current queue state immediately. They can buzz immediately but aren't on the scorecard until the host adds them.

### Reconnection

A dropped player's browser silently resumes their exact same buzz identity — via a rejoin token stored in `localStorage`, keyed per room (`qb_rejoin_<join_code>`) — as long as it's the same device and the room still exists. On every socket `connect` (first load and every reconnect alike), the client checks that storage first: found → emits `player:rejoin` directly, skipping name-entry entirely; not found → falls back to `?name=` URL auto-join, then manual name entry. A tiny inline script in `<head>` hides the join form synchronously if a token is present, so a reload never flashes a login screen before resuming. A rejected rejoin (invalid/foreign/expired token) clears the stale `localStorage` entry, reveals the join form, and surfaces a plain-language reason. Repeated/rapid reconnects are safe: each rejoin resolves to the same token → same `player_id`, no duplicate identities.

A device with no valid token — first-time join, a different device, or cleared storage — falls back to the original behavior: reopen the link, enter any name, get a fresh buzz identity. Their roster entry and scores are unchanged on the server either way. The host bridges the queue name to the correct roster row when scoring a fresh identity. Players are asked to reuse a consistent name to make this easy, but the system neither enforces nor relies on it. A player mid-queue when their connection drops keeps that exact queue position on reconnect — the queue is keyed by `player_id`, which a rejoin never changes.

No cross-device identity — a token lives in one browser's `localStorage`; joining from a second device is always a new buzz identity. No token expiry/rotation, and no server-side identity beyond the in-memory `Player` record — a server restart wipes everything, same as all other state.

## 11. Non-functional requirements

- **Single worker mandatory.** `gunicorn -k eventlet -w 1`. Two workers without shared state silently breaks the queue and scorecard.
- **Async mode pinned to `eventlet`.** Not substitutable — a mismatch produces silent connection failures.
- **Per-room host token.** Server-generated (`secrets.token_urlsafe`) at room creation; forms `/host/<join_code>/<host_token>` and `/present/<join_code>/<host_token>`. Not read from `os.environ`; no global secret to configure.
- **Latency.** Buzz ordering is server-arrival FIFO. Network RTT differences are accepted, not equalized.
- **Scale.** ~11 sockets per room. Load is trivial.
- **Volatility.** A restart wipes all state, including uploaded quiz content. Acceptable — a quiz is one session; the QM re-uploads. Join codes and host tokens reset on restart; nothing is configured to survive it.
- **No third-party runtime dependency.** Every JS and CSS asset a page needs is served from our own origin, so a page either loads fully or not at all — it can never render complete-looking but inert because an external host was blocked. If a script does fail to load, each page's inline guard shows a visible error instead of leaving dead controls.
- **Pinned runtime.** `.python-version` pins the interpreter and `requirements.txt` is an exact freeze of every runtime package, transitives included, resolved against that same Python. The host's default Python is deliberately not relied on — it moves, and a package set resolved against a different version is not the one that ships. Rebuilding must reproduce the same stack — `eventlet` and `gunicorn` are version-coupled (later Gunicorn dropped the eventlet worker), and `python-socketio` must keep speaking the protocol the vendored client is frozen against.
- **Deployment.** The app: a single small always-on host (VM or PaaS dyno), HTTPS, WebSocket upgrades permitted. No redeploy needed to change quiz content — the QM uploads per room at runtime. The public landing page: static files on GitHub Pages, deployed by `.github/workflows/pages.yml` — deliberately a second host, so a first-time visitor never waits on the app's free-tier cold start. Same no-third-party rule as the app: it loads only its own files, and carries a verbatim copy of the app's colour token blocks (a test fails if they drift).

## 12. Locked decisions (do not revisit without a spec change)

- **Shared permalink or room code, no separate auth.** `/play/<code>` embeds the join code; players only type a name.
- **Per-room host token, not a `HOST_SECRET` env var.**
- **FIFO buzz ordering** by server arrival time.
- **Open queue with freeze + reset.** Advisory; one entry per player per round.
- **Split-value scoring.** Host enters per-player amounts; server stores verbatim. `±value` buttons are editable quick-fills, not fixed events.
- **No undo/redo for scores.** Re-clicking a cell and re-submitting is sufficient. (`question_cancel` is a separate pre-score reveal-undo; player/roster removal is a separate, genuine data-loss action — neither is a scoring undo.)
- **`host:question_submit` is atomic.** Saves all scores + closes the question in one event. Blank rows are skipped (no entry created). All rows blank = Passed; at least one row with a value = Awarded. Re-submitting overwrites.
- **Cell states: Unplayed / Awarded / Passed.** Passed = zero entries only. Awarded gets a green/red color split (green if any entry is positive, red if a negative entry exists and none is positive); Unplayed and Passed each render a single color.
- **The reveal/scoring panel covers the board**, and its title names the category and value, so the open tile has no marking of its own.
- **Totals: Board + Total columns, always visible, sorted by board score descending.**
- **Board navigation: `[← Prev]` `[Next →]`, locked while a question is live.**
- **Lobby → live gate.** Roster snapshotted at Start; host can add players afterward.
- **Reconnection resumes identity via rejoin token, same device only.** A different device or cleared storage is always a fresh buzz identity; the host bridges it to the correct roster row.
- **Scoring panel always reflects the live roster.** Players added post-Start appear in every reveal/scoring panel opened after that point, including re-opened closed cells, with `—` on questions closed before they were added.
- **`host:roster_add { name }` creates a standalone roster entry**, unlinked to any buzz identity.
- **Quiz content is uploaded per room as an XLSX/zip bundle**, never authored in-app, never CSV.
- **The summary view is a page, not a phase.** No `ended` state was added; `phase` stays `lobby | live`.
- **Buzz stats count only questions closed by `question_submit`**, and only the final sub-round within each — a QM-initiated `queue_reset` discards everything before it and restarts the clock. `t0` is the reveal, or the last reset if there was one.
- **Buzz averages divide by the player's own buzz count**, never by the number of questions.
- **The buzz table is keyed to buzz identity, never the roster.** Scoring and buzzing are separate identity tracks (§5) and this table belongs to the buzzing one. Keying it to the roster silently produced an empty table for the common flow where the QM starts the quiz first, players join by code afterwards, and the QM then adds matching scorecard rows by hand — every human has two `Player` records there, and the roster holds the one that cannot buzz.
- **A re-scored question amends its original point on the chart**, shifting later points; it never appends a new one. The event log stays append-only (§5) and the chart reads the latest submit per question, plotted at that question's first-submit position.
- **The landing page is static and separate from the app.** It hands off by URL only (`/play/<CODE>`, `POST /rooms`) — no API, no CORS, no shared state. `/rooms` also creates a room on a plain `GET`: when the free Render instance is asleep, Render answers the `POST` with its own wake-up page and then reloads the address as a `GET`, which a `POST`-only route rejected with a 405. A stray `GET` costs one empty in-memory room, gone at the next restart; the app keeps its own `/` join/host page for anyone who goes there directly.
- **Theme is per-browser, never room state.** The server never sends or stores it.
- **Board look is room state, never per-browser.** The look belongs to the event, not the QM's laptop: every quiz starts on Standard, and the presentation view shows the right look on any device that opens it. (It was per-browser when first shipped, which carried one quiz's look into the next.)
- **No charting library.** The chart is hand-rolled SVG — same no-third-party-runtime rule as the vendored Socket.IO client.
- **Socket.IO client is self-hosted, never CDN-loaded.** A DNS-level block of `cdn.socket.io` on one player's network silently killed their page mid-game (2026-08-23): `io` was undefined, the entry script threw before attaching any listener, and every button looked fine but did nothing.

## 13. Acceptance criteria

- Landing page: a player can join an existing room by code, or a host can create a new room.
- Host opens the control center; sees the join link/code and the lobby player list.
- Server boots with no quiz content; lobby works pre-upload; the quiz cannot start without a valid upload. A malformed bundle is rejected with per-row, human-readable errors; a valid re-upload succeeds without a restart.
- Host clicks "Start quiz" — roster freezes, buzzing opens.
- Players buzz; host sees the correct FIFO queue; each player sees their own position. Host can freeze and reset the queue.
- QM reveals a question from the board; it appears on the presentation view (text and image cases both). QM sees the answer privately on reveal; players (via the shared presentation window) see it only after answer-reveal.
- Cancel from Revealed or AnswerShown returns the tile to Unplayed, clears the presentation view and the queue, and writes no scores.
- Scoring + close from the reveal panel marks the tile Awarded/Passed (green/red as appropriate) on both the control center and the presentation view.
- Reopening an Awarded/Passed question shows question and answer together immediately, marked "reviewing"; resubmitting scores closes it again; cancelling a reopened correction without resubmitting returns it to its prior state, unchanged.
- A dropped player reconnecting on the same device silently resumes their identity and queue position, no re-entry.
- Host can remove a lobby entry pre-Start, and a roster member (discarding their scores) post-Start; the removed player, if connected, lands back on a working join form.
- Totals panel shows Board and Total columns, sorted by board score descending. Board Prev/Next navigation works and is locked while a question is live.
- The summary view opens at any point and shows final standings, a cumulative score chart in play order, and buzzer stats, updating live as questions close. Each chart line ends on that player's standings total, and re-scoring an early question moves its own point rather than adding one. Buzzes on a cancelled question, and buzzes the QM cleared with a reset, are absent from the stats.
- No question text, answer, or media URL ever reaches a player socket or a player-reachable route.
- A full quiz (multiple boards, image questions included) runs end-to-end with the QM touching only the control center and presentation view — no external slides, no tab-switching.
- Single eventlet worker on a public host, survives a full quiz without restart.

## 14. What's next

Forward-looking feature ideas are tracked as GitHub Issues, not in this file. This file describes the system as it exists today.
