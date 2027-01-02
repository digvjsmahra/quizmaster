import os
import secrets
import tempfile
import time

import eventlet

eventlet.monkey_patch()

from flask import Flask, render_template, abort, redirect, request, send_file  # noqa: E402
from flask_socketio import SocketIO  # noqa: E402
from werkzeug.utils import safe_join  # noqa: E402
from bundle_loader import MEDIA_MIME_TYPES, extract_media, parse_bundle, sniff_image_format  # noqa: E402
from game import LOOKS, Game  # noqa: E402

# ------------------------------------------------------------------
# Server boots content-less — quiz content is uploaded per-room at
# runtime (see the /upload route below), not loaded at startup.
# ------------------------------------------------------------------

rooms: dict[str, dict] = {}  # join_code → {"game": Game, "host_token": str}

# ------------------------------------------------------------------
# Flask + SocketIO
# ------------------------------------------------------------------

app = Flask(__name__)
app.config["SECRET_KEY"] = secrets.token_hex(16)
app.config["MAX_CONTENT_LENGTH"] = 25 * 1024 * 1024  # 25 MB — bundles carry images
socketio = SocketIO(app, async_mode="eventlet", cors_allowed_origins="*")

# One version per process boot, appended to static asset URLs as ?v=... so a
# new deploy immediately busts browser/CDN caches instead of waiting out
# their max-age — a stale-cached JS file paired with a freshly-deployed HTML
# template that changed together (different element IDs, etc.) fails in
# confusing ways otherwise.
ASSET_VERSION = str(int(time.time()))


@app.context_processor
def inject_asset_version():
    return {"asset_version": ASSET_VERSION}


@app.route("/")
def index():
    return render_template("create.html")


# GET as well as POST: when the free Render instance is asleep, Render
# answers the landing page's POST with its own wake-up page, which then
# reloads this URL as a GET — a POST-only route turned that into a 405
# (SPEC.md §12).
@app.route("/rooms", methods=["GET", "POST"])
def create_room():
    host_token = secrets.token_urlsafe(16)
    game = Game()
    rooms[game.join_code] = {"game": game, "host_token": host_token}
    return redirect(f"/host/{game.join_code}/{host_token}")


@app.route("/host/<join_code>/<host_token>")
def host_page(join_code, host_token):
    room = rooms.get(join_code)
    if not room or room["host_token"] != host_token:
        abort(404)
    return render_template("host.html", join_code=join_code, host_token=host_token, looks=LOOKS, look=room["game"].look)


@app.route("/present/<join_code>/<host_token>")
def present_page(join_code, host_token):
    room = rooms.get(join_code)
    if not room or room["host_token"] != host_token:
        abort(404)
    return render_template("present.html", join_code=join_code, host_token=host_token, look=room["game"].look)


@app.route("/summary/<join_code>/<host_token>")
def summary_page(join_code, host_token):
    room = rooms.get(join_code)
    if not room or room["host_token"] != host_token:
        abort(404)
    return render_template("summary.html", join_code=join_code, host_token=host_token)


@app.route("/host/<join_code>/<host_token>/upload", methods=["POST"])
def upload_bundle(join_code, host_token):
    room = rooms.get(join_code)
    if not room or room["host_token"] != host_token:
        abort(404)
    if room["game"].phase == "live":
        return {"errors": [{"row": None, "message": "This quiz has already started. Create a new room to use a different file."}], "warnings": []}, 409

    uploaded = request.files.get("bundle")
    if not uploaded:
        return {"errors": [{"row": None, "message": "No file was uploaded"}], "warnings": []}, 400

    result = parse_bundle(uploaded.stream)
    if result.errors:
        return {
            "errors": [{"row": e.row, "message": e.message} for e in result.errors],
            "warnings": result.warnings,
        }, 422

    room["game"].load_questions(result.boards)
    # Base name only — some browsers send a full path — and bounded, since
    # it is echoed back to the control center.
    room["game"].bundle_name = os.path.basename((uploaded.filename or "").replace("\\", "/"))[:120] or None
    room["game"].media_dir = None
    if result.media_names:
        media_dir = tempfile.mkdtemp(prefix=f"room_{join_code}_")
        extract_media(uploaded.stream, media_dir)
        room["game"].media_dir = media_dir

    socketio.emit("state:scores", room["game"].get_scores_payload(), to=f"host_{join_code}")
    socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")
    return {"errors": [], "warnings": result.warnings}, 200


@app.route("/media/<join_code>/<host_token>/<filename>")
def media_file(join_code, host_token, filename):
    room = rooms.get(join_code)
    if not room or room["host_token"] != host_token:
        abort(404)
    if not room["game"].media_dir:
        abort(404)
    # A resolved filename can be extension-less on disk (bundle_loader.py
    # matches media by base name only), so Flask's usual extension-based
    # Content-Type guessing doesn't apply — the real format is sniffed from
    # content instead, same as at upload time. safe_join (not a raw
    # os.path.join) preserves the path-traversal protection
    # send_from_directory would otherwise have given us for free.
    path = safe_join(room["game"].media_dir, filename)
    if not path or not os.path.isfile(path):
        abort(404)
    with open(path, "rb") as f:
        header = f.read(16)
    mimetype = MEDIA_MIME_TYPES.get(sniff_image_format(header), "application/octet-stream")
    return send_file(path, mimetype=mimetype)


@app.route("/rooms/<join_code>/validate")
def validate_room(join_code):
    if join_code.upper() in rooms:
        return {"valid": True}
    return {"valid": False}, 404


@app.route("/play/<join_code>")
def player_page(join_code):
    code = join_code.upper()
    if code not in rooms:
        # A stale permalink, or a mistyped code handed off from the public
        # landing page: show the join page with the code kept and the same
        # inline error the join form shows (SPEC.md §2: never a bare 404).
        prefill = code if len(code) == 4 and code.isalnum() else ""
        return render_template("create.html", prefill_code=prefill, room_not_found=True), 404
    return render_template("player.html", code=code)


import events  # noqa: E402
events.register(socketio, rooms)

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8000))
    socketio.run(app, debug=True, use_reloader=False, port=port)
