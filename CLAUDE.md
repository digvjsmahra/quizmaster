# CLAUDE.md

Guidance for Claude Code in this repo. `SPEC.md` is *what* to build; this file is *how*.

## What this is

A real-time quiz buzzer. The host creates a room from the landing page and gets a unique control center URL; ~10 players join via a shared link or by entering a 4-char room code at the landing page. Flask + Flask-SocketIO backend, vanilla-JS frontend, no build step, quiz content uploaded per-room as an xlsx/zip bundle, all state in memory.

## Spec

`SPEC.md` is the single, living source of truth for current system behavior. Most changes are edited into it directly, in the same work item as the code change that causes them — not spun into a new file. A `size:L`/multi-session build may use a temporary working `SPEC V<N>.md` while in progress (see "Large builds use a temporary delta file" under Workflow below); once it ships and stabilizes, it's folded into `SPEC.md` and deleted. There is no permanent version chain to maintain.

(The project previously kept a permanent chain — `SPEC V3.md` through `SPEC V8.md` — that was consolidated into this file; the old per-version documents are recoverable from git history if the exact historical delta is ever needed.)

Where a `SPEC.md` section appears to conflict with another, do not silently assume it's a contradiction to resolve — some are deliberate, coexisting distinctions. E.g. the buzz-identity vs. roster separation: a real player joining via URL/code reflects immediately on the player-facing buzzer/queue (`virtual=False`), but the control-center roster only reflects the Start-time snapshot or host-added (`virtual=True`) entries. Read superficially, "player joins" vs. "roster doesn't update" looks like a contradiction; it's actually two intentionally separate tracks (see "Two player identity types" below). Flag the apparent conflict to the user and ask which reading is intended before acting on it.

## Golden rules

1. **Single worker.** State is in-process and unshared. Run as exactly one worker (`gunicorn -k eventlet -w 1`). Never add Redis or a message queue.
2. **In-memory only.** No database, no ORM, no durable on-disk persistence. Quiz content comes from a per-room uploaded bundle (SPEC.md §6), held in memory plus an ephemeral temp-dir for media, wiped on restart.
3. **No build step.** Vanilla JS + server-rendered HTML. The Socket.IO client is vendored into `static/js/` and served same-origin — never from a CDN (SPEC.md §12). No npm, bundlers, or transpilers. This covers the static landing page in `site/` too: hand-written HTML/CSS/JS, its own files only, no fonts or scripts from elsewhere.
4. **Never leak questions or scores to players.** Player-bound emits carry only join state and queue position. Any question, answer, or score in a player payload is a bug. (The boundary also covers routes and media, not just payloads — see SPEC.md §4.)
5. **Host enters scores; server stores verbatim.** Awards may be decimal or negative. The server never computes scores from the uploaded quiz content — `value` is used only for tile labels and `±value` quick-fill defaults. Scoring is always against roster entries, never from the queue.
6. **No undo/redo.** The always-open scorecard grid is the correction mechanism — the host re-clicks a cell and re-submits. (`question_cancel` is a pre-score reveal-undo, not a scoring undo — distinct from this rule. See SPEC.md §7. This rule still governs scoring corrections.)
7. **Async mode is pinned to `eventlet`.** Do not substitute `gevent` or `threading`.
8. **No features beyond `SPEC.md §2`'s scope.** Stop and ask before building anything not listed there.
9. **Minimal dependencies, fully pinned.** Flask, Flask-SocketIO, eventlet, gunicorn, `openpyxl`. Justify anything else. `requirements.txt` is an exact freeze including transitives, and `.python-version` pins the interpreter — a rebuild must never change the stack (SPEC.md §11); add a dep by pinning the top level and regenerating per that file's header, on the Python in `.python-version` (transitives differ between versions). Render reads `.python-version` or `PYTHON_VERSION`, never `runtime.txt` — a `runtime.txt` here was silently ignored for the life of the project. Test-only deps go in `requirements-dev.txt`. (`openpyxl` is required for the XLSX bundle parser — see SPEC.md §6. The earlier CSV path and its stdlib `csv` usage have been retired.)

## Tech stack

Python 3.11+, Flask, Flask-SocketIO, eventlet, gunicorn, openpyxl. Vanilla JS + HTML; Socket.IO client vendored and served same-origin. Quiz content from a per-room uploaded xlsx/zip bundle; in-memory Python objects for state.

## Project layout

```
app.py            # Flask app + SocketIO init + HTTP routes (incl. per-room upload + media routes)
game.py           # all in-memory state and game logic (phase, roster, queue, scoring, event log)
stats.py          # pure derivations over the event log (buzz stats) — no game.py import, see its header
events.py         # SocketIO event handlers — thin wrappers that delegate to game.py
bundle_loader.py  # zip/xlsx bundle parser + validation + media extraction (SPEC.md §6)
templates/
  create.html     # landing page — join by code or create a new room
  player.html     # waiting → buzzer → queue-position (single page, JS-driven)
  host.html       # control center. Lobby: upload, preview (a small presentation view + row of looks), start.
                  #   Live: the board in the room's look + queue + totals + "Change look". One question panel
                  #   (peek + reveal) and one row of looks, which host.js moves between the two phases
  present.html    # read-only presentation view (SPEC.md §8) — stage + sidebar, no interaction
  summary.html    # read-only summary view (SPEC.md §8) — standings + buzzer stats, no interaction
static/
  js/socket.io.min.js  # vendored Socket.IO 4.7.5 client (see "Vendored Socket.IO client" below)
  js/theme.js     # loaded sync in every <head>: stamps <html data-theme> from the qb_theme
                  #   override or the OS setting; window.qbTheme (incl. mountToggle, the header sun/moon toggle)
  js/create.js    # OTP input logic, code validation, redirect
  js/player.js    # rejoin_token persisted to localStorage; connect handler prefers silent rejoin over name entry (SPEC.md §10)
  js/media.js     # shared between host.js/present.js: mediaImagesHtml() — the one identical sliver of question rendering
  js/host.js      # includes the reveal-flow rewire (question_reveal/answer_reveal/question_cancel/board_select) and the shared modal (peek + reveal)
  js/present.js   # pure rendering — state:presentation + state:queue, no emits beyond present:join
  js/summary.js   # pure rendering — state:summary only, no emits beyond summary:join;
                  #   includes the hand-rolled SVG chart (no charting library — see SPEC.md §8)
  img/looks/      # per board look: artwork SVGs (used by styles.css) + <id>-thumb.png for the picker
  sample/starter-quiz-bundle.zip  # the lobby's sample quiz ("Try" and "Download"); built by scripts/generate_sample_bundle.py
  css/styles.css  # light :root + dark [data-theme="dark"] token blocks (colors/radii/shadows/
                  #   chart/buzzer) + all page styles
site/             # public landing page — static, GitHub Pages (SPEC.md §2, §11); not served by Flask
  index.html
  styles.css      # verbatim copy of the app's two token blocks (tests/test_site_tokens.py) + landing styles
  js/landing.js   # APP_URL (the only place the app's address appears) + code box → /play/<CODE>
  img/            # screenshots (light + dark) and the real Google Meet game photo
  favicon.svg     # two-tone "QM" tile (+ favicon-32.png / apple-touch-icon.png fallbacks);
                  #   the same three files are copied into static/ for the app's pages
scripts/generate_sample_bundle.py  # regenerates the sample bundle — run by hand after changing it
.github/workflows/pages.yml  # deploys site/ to Pages on pushes to main that touch it
requirements.txt
```

## Vendored Socket.IO client

`static/js/socket.io.min.js` is a committed copy of the official 4.7.5 build (`https://cdn.socket.io/4.7.5/socket.io.min.js`, MIT). Never re-point a template at a CDN — see SPEC.md §12 for why.

**When to bump it:** only when there's a reason — a published advisory against `socket.io-client`, or a client bug you actually hit. Not on a schedule. The CDN URL it replaced was hard-pinned to 4.7.5 as well, so vendoring introduced no new version drift; the file is a static client speaking a frozen protocol.

**What must stay in sync:** the wire protocol, not the package version. Client 4.x speaks Socket.IO protocol v5 / Engine.IO protocol v4, which every `python-socketio` 5.x serves — so any 4.x client works against any 5.x server. Only a client 5.x or a `python-socketio` 6.x could break that pairing, and as of 2026-09-11 neither exists (npm `latest` is 4.8.3). If `python-socketio` ever goes 6.x, check its protocol support before upgrading the server, and bump the client in the same change. Both halves of that pairing are pinned: the client on disk, `python-socketio`/`python-engineio` in `requirements.txt`.

**To bump:** re-download from the URL above, update the version in this file and in the `test_vendored_socketio_client_is_served` assertion in `tests/test_integration.py`.

## Configuration

No required env vars. Rooms are created dynamically via the landing page UI; each room has a server-generated per-room host token. No HOST_SECRET needed.

The server boots with no quiz content. Each room's QM uploads a quiz bundle (`.zip` of `quiz.xlsx` + optional `media/`) from the control center before the quiz can start — content is per-room, not shared. A restart wipes all in-memory room state, including uploaded content — acceptable, as each quiz is a single session and the QM re-uploads.

## Commands

```bash
# Setup (prod runs Python 3.13 — see .python-version)
python3.13 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt

# Dev
python app.py

# Production (single worker is mandatory)
# Prod's real build/start commands live in the Render dashboard, not this
# repo — there is no render.yaml (the service isn't blueprint-managed, and
# a stale one was deleted). Golden rule 1's `-w 1` is therefore enforced by
# a dashboard field that code review can't see. Verified in prod by
# creating a room and re-fetching it: a second worker would lose it.
gunicorn -k eventlet -w 1 -b 0.0.0.0:${PORT:-8000} app:app

# Landing page (site/) — deploys itself: a push to main touching site/ runs
# .github/workflows/pages.yml. To preview locally, open site/index.html or
# serve the folder; set APP_URL in site/js/landing.js to a local app to try
# the join/host handoff.

# Tests
pytest
```

## Conventions

- Pure logic in `game.py`; event handlers in `events.py` are thin shells (validate → call game.py → broadcast).
- Emit minimal derived state (e.g. the full ordered queue), never raw internals.
- Generate IDs server-side; never trust client-supplied IDs.
- No reconnection identity matching *between devices*. Roster entries are always durable. On the *same* device, a buzz identity now persists across reconnects via a rejoin token (SPEC.md §10) — only a token-less device (first join, a different device, cleared storage) gets a fresh, disposable buzz identity.
- Player UI is one page — buzzer view contains the queue list and sections inline; no separate route or view for queue position.
- Responsive layout for phones.
- **Presentation view sizes are a share of the window.** Anything new under `.present-wrap` is sized `max(<N> * var(--px), <N>cqh)` (`cqw` for widths), never fixed pixels and never with an upper cap. `cqh` means the window on the presentation page and the frame in the host page, which draws the same classes in a `.stage-frame` for the lobby's preview (`.is-preview`) and the live board (`.is-live`). Check all three after a change. Fixed sizes are unreadable on a TV (SPEC.md §8, **Sizing**). Restyle a class shared with the control center under `.present-wrap`, so the control center doesn't change.
- **The landing page's token blocks are a verbatim copy of the app's.** Change a colour in `static/css/styles.css`, then re-copy both blocks into `site/styles.css`; `tests/test_site_tokens.py` fails until you do. Landing-only values go in the separate `--site-*` block below the copy.
- **No raw colour values outside the two token blocks** at the top of `styles.css` (light `:root`, dark `:root[data-theme="dark"]`) — component CSS and JS reference `var(--…)` only, so every colour has a dark value. A new token needs both. One exception: a board look (SPEC.md §8) keeps its raw values in its own `.look[data-look="…"]` token block, which re-values the shared tokens only inside an element with class `look` (the presentation view; on the host page the preview, the question panel and, after Start, the backdrop, board row, board and sidebar), and in its artwork files. **To add a look:** an entry in `game.py`'s `LOOKS`, that token block (same token names as the other looks) and a `.look-art` rule in `styles.css`, and its files in `static/img/looks/`, including a 384×216 `<id>-thumb.png` taken from the real view; `tests/test_looks.py` fails until all are there. If its artwork reaches the heading, give the board name a backing too (`--look-title-bg` and the `.present-board-label` rule), so a long name stays readable. A large piece that stands behind the presentation's sidebar is sized in `--side-u`, which the live host page sets to 0. Check the board, question and picture-answer slides in Safari as well as Chrome; they size pictures differently. A look never displays wording of its own. SVG marks set colour via `style="…var()"`, never a presentation attribute (those don't resolve `var()`).
- **UI copy is sentence case** — capitalise the first word and proper nouns only, for every kind of copy: headings, card labels, buttons, badges, captions, empty states, errors — including error and validation messages the server sends for the UI to display. Not Title Case ("Join room", not "Join Room") and not all-lowercase ("Clear queue", not "clear queue"). Two exceptions: the player's "BUZZ" button, a display element rather than a label, and the landing page's lowercase "or" divider between joining and hosting, a separator rather than copy. A leading icon or symbol doesn't change this ("⚠ Reconnecting…", "🔒 Buzzing stopped"). An identifier keeps its own case even as the first word — a bundle column or filename stays as the QM typed it ("Row 3: board is required", "quiz.xlsx has no header row"). Card labels are written in sentence case and uppercased by CSS (`.card-label`), so don't type them in caps.
- **Trailing period only when the copy has more than one sentence.** "No buzzes yet" — no period; "No room found with that code. Ask your host for the latest code." — periods. A list keeps one style throughout: if any item needs periods, every item gets them.
- Fail loudly on a malformed upload: every row's errors surface together in one pass, not just the first.
- **Two player identity types**: `virtual=False` (real socket connection, joined via URL/code) and `virtual=True` (host-added scorecard entry, no socket). `get_active_players()` returns only non-virtual connected players for the players' `state:players`. The roster contains both; the scorecard shows both; player phones see only non-virtual. Every `Player` also carries a `rejoin_token` (SPEC.md §5) — for `virtual=False` players it's how their browser silently resumes the same identity across reconnects; `virtual=True` entries have one too (simpler than conditionally generating it) but it's never handed to a client since they have no socket.
- **`state:players`** is the presence event (who's in the room), sent with two payloads: players get connected non-virtual players only (`get_active_players()`, the phone's "Others"); the host gets every lobby entry with a `connected` flag (`get_lobby_players()`, "Players joined" — disconnected ones dimmed, since Start still snapshots them). **`state:roster`** does not exist — the host's roster is derived from `state:scores`. Never conflate the two.

## Testing

Unit-test `game.py`: join, FIFO buzz ordering, freeze/reset, host-entered awards (split/decimal/negative), `question_submit` overwrites, Start roster snapshot (real players only, not virtual), `roster_add` virtual flag, `get_active_players` excludes virtual, `get_lobby_players` keeps disconnected entries with `connected: False` (and matches the Start snapshot), cell-state derivation (Unplayed/Awarded/Passed), per-board and cumulative totals, `player_rejoin` (valid token resumes the same identity, unknown/virtual token rejected, roster/scores/queue untouched), `remove_player` (deletes a lobby entry, rejected once live, rejected for an unknown id), `remove_from_roster` (deletes a real or virtual roster member and discards their scores, rejected before Start, rejected for an unknown id), `_cell_state`'s `negative_only` flag (green/red truth table: all-positive, mixed, all-negative, negative+zero, all-zero), event log (`seq` 1-based and monotonic, every log point's payload, a buzz's `at` equalling its `BuzzEntry.received_at`, `player_name` surviving `remove_from_roster`, rejected buzzes not logged, and a manual `queue_reset` logged while `question_submit`/`question_cancel`'s implicit clear is not).

Unit-test `stats.py` through a real `Game`, so the log under test is the one the app produces: the episode rule (normal, cancelled, cancel-then-re-reveal, `reviewing` reopen, dead-period buzz, still-open question) and the sub-round rule (accidental buzzes discarded by an immediate reset, a re-buzz timed from the reset not the reveal, no double-count across sub-rounds, freeze-without-reset still timed from the reveal, a trailing reset yielding no buzz data). Plus: averages divide by the player's own buzz count, and rows come from buzz identities rather than the roster — a post-Start joiner who never reaches the scorecard still gets a row, a roster made entirely of host-added entries still yields the real buzzers' rows, host-added entries never appear even when they share a name with a real player, a same-device rejoin stays one row, and a removed player drops out. For `score_timeline`: play order not board order, series lead with zero, a correction amends its original point and shifts later ones without appending, virtual entries *included* (unlike the buzz table), and the invariant that each series' last point equals `get_standings()`'s total.

Unit-test `bundle_loader.py` independently of `game.py`: valid parse, every structured-error path (missing columns, empty fields, non-numeric or non-positive value, duplicate `question_id`, no data rows, unsupported/missing media), missing-question warnings (one per uneven category, compared within a board, none on a rejected file), xlsx cell-type normalization, and `extract_media`.

Integration tests with the Flask-SocketIO test client: join → buzz → queue broadcast; room validation (valid/invalid/case-insensitive); `/play/<unknown code>` renders the join page with the code kept and the inline error (not a bare 404 page); late joiner behind frozen queue; `player:rejoin` restores identity + queue state, and survives a stale disconnect arriving after the new connection (SPEC.md §9); `host:player_remove` kicks the target socket with `player:removed` before disconnecting it, works on a disconnected lobby entry, and is rejected once live (SPEC.md §9); a player disconnect reaches the host's lobby list as `connected: False`, a rejoin restores it, and a stale disconnect after a rejoin never dims it; `host:roster_remove` discards scores and broadcasts `state:scores` to every host tab, and is rejected before Start (SPEC.md §9); `/summary` 404s without the host token, `summary:join` bootstraps `state:summary`, closing a question and changing the roster both rebroadcast it, and it never reaches a player or presentation socket; the served sample quiz uploads with no warnings under the name "Sample quiz", can be started, and is replaced by the next valid upload but not a rejected one; the host page keeps every upload control. `tests/test_looks.py` covers board looks: a new room is Standard, the host and presentation pages are served in the room's look, unknown looks are rejected, `state:look` reaches host and presentation sockets but never players or the summary, a late window and a replaced quiz keep the look, a live question is untouched by a change, and every look has its styles, tokens, thumbnail and artwork files (each present and valid SVG). `tests/test_site_tokens.py` checks the landing page's token blocks still match the app's. No browser/E2E tooling.

## Workflow

- **Plan mode for anything touching more than one file.**
- Read files only when making a specific change, not to "understand" them.
- Commit between features, not within them.
- When a plan changes `SPEC.md`-documented behavior, updating `SPEC.md` — directly, or via a temporary delta file for a `size:L` build (see below) — is part of the same work item as the code change, not a follow-up.
- Before calling `ExitPlanMode`, explicitly check the plan's locked-in decisions against `SPEC.md` — don't wait for the user to notice a gap and ask (this nearly happened during A2 planning: re-upload gating and the pre-Start Q&A peek were both new decisions with no spec trace until caught in review).

### Large builds use a temporary delta file

A `size:L`/multi-session build (the repo's issue-sizing convention) may be drafted as a working `SPEC V<N>.md` while in progress, rather than edited directly into `SPEC.md` — a scoped, reviewable design doc that captures "why" reasoning while it's fresh, without disturbing the current-state spec mid-build. Once it ships and stabilizes, fold its content into `SPEC.md` and delete the delta file — it's a working document, not a permanent addition to a chain.

Worked example, from the presentation platform (the largest build so far, originally `SPEC V3.md`, since folded into `SPEC.md`): it shipped as two phases split into four sub-sessions —

- **A1 (parser):** zip/xlsx parsing + validation logic (structured per-row errors). No route, no UI wiring — unit-testable in isolation.
- **A2 (loader wiring):** upload route, per-room content storage, "no upload → no board → no start" gate, board materializes in the control center. A checkpoint the quiz could still run from (manual scoring panel, no reveal flow) if the next two sessions slipped.
- **B1 (state machine):** the reveal/answer/cancel events and the queue lifecycle, scoring panel relocated into the reveal flow. Server-side only — testable via the Flask-SocketIO test client, no presentation view yet. The scoring-submit hard gate intentionally stayed deferred to B2, built together with the only UI that would ever trigger a reveal in the first place — not an oversight; gating earlier would've risked breaking the currently-deployed scoring flow if B1 shipped before B2 was ready.
- **B2 (presentation view):** the presentation route, protocol, template/JS — the visual payoff, depending on B1 already emitting correct state — plus the control-center rewire and the hard gate deferred from B1.

Each session ended with a project-memory checkpoint: what shipped, key decisions, what the next session builds on. Apply the same shape to the next `size:L` build.

## When unsure

Pause and confirm if a request requires a database, auth, multiple games, pushing content to players, board authoring, undo/redo, or anything not in `SPEC.md §2`.

## Legacy reference material (do not use)

These files predate current spec/design decisions and must not be treated as the current data or design contract:

- `legacy-qm-control-center-mockup.jpg` — predates V2 (its cell states don't even distinguish awarded from negative; both render green).
- `data/legacy-quiz_sample.csv` — wide-format CSV (`Category, Q10, A10, Q20, A20, ...`); `SPEC.md` §6 commits to long-format `.xlsx` in a `.zip` bundle as the only import contract. Do not use this file's shape as a reference when working on the bundle loader.
