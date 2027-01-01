from flask import request
from flask_socketio import disconnect, emit, join_room

_sid_player: dict[str, str] = {}  # sid → player_id
_sid_room: dict[str, str] = {}    # sid → join_code


def register(socketio, rooms):
    @socketio.on("disconnect")
    def on_disconnect():
        join_code = _sid_room.pop(request.sid, None)
        pid = _sid_player.pop(request.sid, None)
        if join_code and pid:
            room = rooms.get(join_code)
            # A player can already be back on a new sid (rejoin after this
            # connection went stale but before its disconnect was detected)
            # — don't clobber the freshly-restored connected=True.
            if room and pid in room["game"].players and pid not in _sid_player.values():
                room["game"].players[pid].connected = False
                socketio.emit("state:players", {"players": room["game"].get_active_players()}, to=f"players_{join_code}")
                socketio.emit("state:players", {"players": room["game"].get_lobby_players()}, to=f"host_{join_code}")

    @socketio.on("player:join")
    def on_player_join(data):
        join_code = (data.get("room_id") or "").strip()
        room = rooms.get(join_code)
        if not room:
            emit("player:rejected", {"reason": "Room not found"})
            return
        name = (data.get("name") or "").strip()
        if not name:
            emit("player:rejected", {"reason": "Name cannot be empty"})
            return
        try:
            player_id, phase = room["game"].player_join(name)
        except ValueError as e:
            emit("player:rejected", {"reason": str(e)})
            return

        _sid_player[request.sid] = player_id
        _sid_room[request.sid] = join_code
        join_room(f"players_{join_code}")
        rejoin_token = room["game"].players[player_id].rejoin_token
        emit("player:accepted", {"player_id": player_id, "phase": phase, "rejoin_token": rejoin_token})
        if phase == "live":
            emit("state:queue", room["game"].get_queue_payload())
        socketio.emit("state:players", {"players": room["game"].get_active_players()}, to=f"players_{join_code}")
        socketio.emit("state:players", {"players": room["game"].get_lobby_players()}, to=f"host_{join_code}")

    @socketio.on("player:rejoin")
    def on_player_rejoin(data):
        join_code = (data.get("room_id") or "").strip()
        room = rooms.get(join_code)
        if not room:
            emit("player:rejected", {"reason": "Room not found"})
            return
        token = (data.get("token") or "").strip()
        result = room["game"].player_rejoin(token)
        if not result:
            emit("player:rejected", {"reason": "Session expired. Please rejoin."})
            return
        player_id, phase = result

        _sid_player[request.sid] = player_id
        _sid_room[request.sid] = join_code
        join_room(f"players_{join_code}")
        emit("player:accepted", {"player_id": player_id, "phase": phase, "rejoin_token": token})
        if phase == "live":
            emit("state:queue", room["game"].get_queue_payload())
        socketio.emit("state:players", {"players": room["game"].get_active_players()}, to=f"players_{join_code}")
        socketio.emit("state:players", {"players": room["game"].get_lobby_players()}, to=f"host_{join_code}")

    @socketio.on("player:buzz")
    def on_player_buzz():
        join_code = _sid_room.get(request.sid)
        player_id = _sid_player.get(request.sid)
        if not join_code or not player_id:
            return
        room = rooms.get(join_code)
        if not room:
            return
        result = room["game"].player_buzz(player_id)
        if result is not None:
            payload = room["game"].get_queue_payload()
            socketio.emit("state:queue", payload, to=f"players_{join_code}")
            socketio.emit("state:queue", payload, to=f"host_{join_code}")
            socketio.emit("state:queue", payload, to=f"present_{join_code}")

    @socketio.on("host:join")
    def on_host_join(data):
        join_code = (data.get("room_id") or "").strip()
        room = rooms.get(join_code)
        if not room:
            emit("error", {"message": "Room not found", "context": "host_join"})
            return
        _sid_room[request.sid] = join_code
        join_room(f"host_{join_code}")
        emit("state:full", room["game"].get_full_state())
        emit("state:look", {"look": room["game"].look})

    @socketio.on("host:start_quiz")
    def on_start_quiz():
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        try:
            room["game"].start_quiz()
        except ValueError as e:
            emit("error", {"message": str(e), "context": "start_quiz"})
            return
        socketio.emit("state:phase", {"phase": "live"}, to=f"players_{join_code}")
        socketio.emit("state:players", {"players": room["game"].get_active_players()}, to=f"players_{join_code}")
        socketio.emit("state:phase", {"phase": "live"}, to=f"host_{join_code}")
        emit("state:scores", room["game"].get_scores_payload())
        socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")

    @socketio.on("host:roster_add")
    def on_roster_add(data):
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        name = (data.get("name") or "").strip()
        if not name:
            emit("error", {"message": "Name cannot be empty", "context": "roster_add"})
            return
        try:
            room["game"].roster_add(name)
        except ValueError as e:
            emit("error", {"message": str(e), "context": "roster_add"})
            return
        socketio.emit("state:players", {"players": room["game"].get_active_players()}, to=f"players_{join_code}")
        emit("state:scores", room["game"].get_scores_payload())
        socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")
        socketio.emit("state:summary", room["game"].get_summary_payload(), to=f"summary_{join_code}")

    @socketio.on("host:roster_remove")
    def on_roster_remove(data):
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        player_id = (data or {}).get("player_id")
        try:
            room["game"].remove_from_roster(player_id)
        except ValueError as e:
            emit("error", {"message": str(e), "context": "roster_remove"})
            return

        removed_sid = next((sid for sid, pid in _sid_player.items() if pid == player_id), None)
        if removed_sid:
            socketio.emit("player:removed", {}, to=removed_sid)
            disconnect(sid=removed_sid)

        socketio.emit("state:players", {"players": room["game"].get_active_players()}, to=f"players_{join_code}")
        socketio.emit("state:scores", room["game"].get_scores_payload(), to=f"host_{join_code}")
        socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")
        socketio.emit("state:summary", room["game"].get_summary_payload(), to=f"summary_{join_code}")

    @socketio.on("host:player_remove")
    def on_player_remove(data):
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        player_id = (data or {}).get("player_id")
        try:
            room["game"].remove_player(player_id)
        except ValueError as e:
            emit("error", {"message": str(e), "context": "player_remove"})
            return

        removed_sid = next((sid for sid, pid in _sid_player.items() if pid == player_id), None)
        if removed_sid:
            socketio.emit("player:removed", {}, to=removed_sid)
            disconnect(sid=removed_sid)

        socketio.emit("state:players", {"players": room["game"].get_active_players()}, to=f"players_{join_code}")
        socketio.emit("state:players", {"players": room["game"].get_lobby_players()}, to=f"host_{join_code}")

    @socketio.on("host:queue_freeze")
    def on_queue_freeze():
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        room["game"].queue_freeze()
        payload = room["game"].get_queue_payload()
        socketio.emit("state:queue", payload, to=f"players_{join_code}")
        socketio.emit("state:queue", payload, to=f"host_{join_code}")
        socketio.emit("state:queue", payload, to=f"present_{join_code}")

    @socketio.on("host:queue_reset")
    def on_queue_reset():
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        room["game"].queue_reset()
        payload = room["game"].get_queue_payload()
        socketio.emit("state:queue", payload, to=f"players_{join_code}")
        socketio.emit("state:queue", payload, to=f"host_{join_code}")
        socketio.emit("state:queue", payload, to=f"present_{join_code}")

    @socketio.on("host:question_reveal")
    def on_question_reveal(data):
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        question_id = (data or {}).get("question_id")
        try:
            room["game"].question_reveal(question_id)
        except ValueError as e:
            emit("error", {"message": str(e), "context": "question_reveal"})
            return
        socketio.emit("state:live_question", room["game"].get_live_question_payload(), to=f"host_{join_code}")
        socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")

    @socketio.on("host:answer_reveal")
    def on_answer_reveal():
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        try:
            room["game"].answer_reveal()
        except ValueError as e:
            emit("error", {"message": str(e), "context": "answer_reveal"})
            return
        socketio.emit("state:live_question", room["game"].get_live_question_payload(), to=f"host_{join_code}")
        socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")

    @socketio.on("host:question_cancel")
    def on_question_cancel():
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        try:
            room["game"].question_cancel()
        except ValueError as e:
            emit("error", {"message": str(e), "context": "question_cancel"})
            return
        socketio.emit("state:live_question", room["game"].get_live_question_payload(), to=f"host_{join_code}")
        socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")
        queue_payload = room["game"].get_queue_payload()
        socketio.emit("state:queue", queue_payload, to=f"players_{join_code}")
        socketio.emit("state:queue", queue_payload, to=f"host_{join_code}")
        socketio.emit("state:queue", queue_payload, to=f"present_{join_code}")

    @socketio.on("host:question_submit")
    def on_question_submit(data):
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        question_id = data.get("question_id")
        raw_scores = data.get("scores") or {}

        if not question_id or not room["game"].question_exists(question_id):
            emit("error", {"message": "Unknown question", "context": "question_submit"})
            return

        scores: dict[str, float] = {}
        for pid, val in raw_scores.items():
            try:
                scores[pid] = float(val)
            except (TypeError, ValueError):
                pass

        try:
            room["game"].question_submit(question_id, scores)
        except ValueError as e:
            emit("error", {"message": str(e), "context": "question_submit"})
            return

        socketio.emit("state:scores", room["game"].get_scores_payload(), to=f"host_{join_code}")
        socketio.emit("state:live_question", room["game"].get_live_question_payload(), to=f"host_{join_code}")
        socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")
        socketio.emit("state:summary", room["game"].get_summary_payload(), to=f"summary_{join_code}")
        queue_payload = room["game"].get_queue_payload()
        socketio.emit("state:queue", queue_payload, to=f"players_{join_code}")
        socketio.emit("state:queue", queue_payload, to=f"host_{join_code}")
        socketio.emit("state:queue", queue_payload, to=f"present_{join_code}")

    @socketio.on("host:board_select")
    def on_board_select(data):
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        try:
            room["game"].select_board((data or {}).get("board_index"))
        except (ValueError, TypeError) as e:
            emit("error", {"message": str(e), "context": "board_select"})
            return
        socketio.emit("state:presentation", room["game"].get_presentation_payload(), to=f"present_{join_code}")

    # Its own event rather than a state:presentation field: a look change
    # must not redraw a live question or replay its answer fade.
    @socketio.on("host:look_select")
    def on_look_select(data):
        join_code = _sid_room.get(request.sid)
        room = rooms.get(join_code) if join_code else None
        if not room:
            return
        try:
            room["game"].set_look((data or {}).get("look"))
        except (ValueError, TypeError) as e:
            emit("error", {"message": str(e), "context": "look_select"})
            return
        payload = {"look": room["game"].look}
        socketio.emit("state:look", payload, to=f"host_{join_code}")
        socketio.emit("state:look", payload, to=f"present_{join_code}")

    @socketio.on("summary:join")
    def on_summary_join(data):
        join_code = (data.get("room_id") or "").strip()
        room = rooms.get(join_code)
        if not room:
            emit("error", {"message": "Room not found", "context": "summary_join"})
            return
        join_room(f"summary_{join_code}")
        emit("state:summary", room["game"].get_summary_payload())

    @socketio.on("present:join")
    def on_present_join(data):
        join_code = (data.get("room_id") or "").strip()
        room = rooms.get(join_code)
        if not room:
            emit("error", {"message": "Room not found", "context": "present_join"})
            return
        join_room(f"present_{join_code}")
        emit("state:look", {"look": room["game"].look})
        emit("state:presentation", room["game"].get_presentation_payload())
        emit("state:queue", room["game"].get_queue_payload())
