"""Board looks (SPEC.md §8): room state, its broadcast, and that every look
the picker offers has its styles and thumbnail."""

import os
import re
from xml.etree import ElementTree

import pytest

from app import app, socketio
from game import LOOKS, Game
from tests.test_integration import _make_bundle_bytes, _upload, room  # noqa: F401

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _client(event, join_code, **extra):
    client = socketio.test_client(app)
    client.emit(event, {"room_id": join_code, **extra})
    return client


def _looks(client):
    return [e["args"][0]["look"] for e in client.get_received() if e["name"] == "state:look"]


def test_new_room_starts_on_standard():
    assert Game().look == "standard"


@pytest.mark.parametrize("bad", ["nope", "", None, 3, ["standard"]])
def test_set_look_rejects_unknown(bad):
    game = Game()
    with pytest.raises((ValueError, TypeError)):
        game.set_look(bad)
    assert game.look == "standard"


def test_look_select_reaches_host_and_presentation_only(room):  # noqa: F811
    join_code, game, _ = room
    host = _client("host:join", join_code)
    other_tab = _client("host:join", join_code)
    present = _client("present:join", join_code)
    summary = _client("summary:join", join_code)
    player = _client("player:join", join_code, name="Asha")
    for client in (host, other_tab, present, summary, player):
        client.get_received()

    host.emit("host:look_select", {"look": "celebration"})

    assert game.look == "celebration"
    for client in (host, other_tab):
        assert _looks(client) == ["celebration"]
    # Only the look: a state:presentation would redraw a live question.
    assert [e["name"] for e in present.get_received()] == ["state:look"]
    assert summary.get_received() == []
    assert player.get_received() == []


def test_look_can_change_while_a_question_is_live(room):  # noqa: F811
    join_code, game, _ = room
    host = _client("host:join", join_code)
    host.emit("host:start_quiz")
    host.emit("host:question_reveal", {"question_id": "1:History:10"})
    live = dict(game.live_question)
    host.emit("host:look_select", {"look": "celebration"})
    assert game.look == "celebration"
    assert game.live_question == live


@pytest.mark.parametrize("payload", [{"look": "nope"}, {"look": ["x"]}, {}, None])
def test_unknown_look_is_rejected_with_an_error(room, payload):  # noqa: F811
    join_code, game, _ = room
    host = _client("host:join", join_code)
    present = _client("present:join", join_code)
    host.get_received()
    present.get_received()
    host.emit("host:look_select", payload)
    errors = [e["args"][0] for e in host.get_received() if e["name"] == "error"]
    assert [e["context"] for e in errors] == ["look_select"]
    assert game.look == "standard"
    assert present.get_received() == []


def test_late_windows_get_the_current_look(room):  # noqa: F811
    join_code, game, host_token = room
    game.set_look("celebration")
    assert _looks(_client("host:join", join_code)) == ["celebration"]
    assert _looks(_client("present:join", join_code)) == ["celebration"]
    http = app.test_client()
    page = http.get(f"/present/{join_code}/{host_token}").get_data(as_text=True)
    assert 'id="present-wrap" data-look="celebration"' in page
    page = http.get(f"/host/{join_code}/{host_token}").get_data(as_text=True)
    assert 'data-look="celebration" aria-pressed="true"' in page
    # Everything that wears the look is served in it, not just the preview.
    assert 'id="preview-stage" data-look="celebration"' in page
    assert 'class="look-option" data-look="standard"' in page
    assert page.replace('class="look-option" data-look="standard"', "").count('data-look="standard"') == 0


def test_replacing_the_quiz_keeps_the_look(room):  # noqa: F811
    join_code, game, host_token = room
    game.set_look("celebration")
    bundle = _make_bundle_bytes(
        [{"board": "B", "category": "C", "value": 10, "question": "Q", "answer": "A"}])
    assert _upload(join_code, host_token, bundle, "new.zip").status_code == 200
    assert game.bundle_name == "new.zip"
    assert game.look == "celebration"


@pytest.mark.parametrize("look", LOOKS)
def test_every_look_has_styles_and_a_thumbnail(look):
    with open(os.path.join(REPO_ROOT, "static/css/styles.css")) as f:
        css = f.read()
    assert f'.look[data-look="{look}"] {{' in css
    assert f'.look[data-look="{look}"] .look-art {{' in css
    assert os.path.exists(os.path.join(REPO_ROOT, f"static/img/looks/{look}-thumb.png"))


@pytest.mark.parametrize("look", LOOKS)
def test_every_look_has_its_artwork(look):
    """A missing or malformed file would silently show as a bare backdrop."""
    with open(os.path.join(REPO_ROOT, "static/css/styles.css")) as f:
        css = f.read()
    rule = css.split(f'.look[data-look="{look}"] .look-art {{')[1].split("}")[0]
    files = re.findall(r'url\("\.\./(img/looks/[^"]+)"\)', rule)
    assert files and len(files) == rule.count("url(")
    for name in files:
        ElementTree.parse(os.path.join(REPO_ROOT, "static", name))


def test_looks_share_one_set_of_tokens():
    """A token one look sets and another forgets would fall back to the
    page's light/dark value, so the blocks must name the same ones.
    OWN are extras that only the looks with a rule for them set."""
    OWN = {"--look-title-bg", "--look-title-edge", "--look-header-alt"}
    with open(os.path.join(REPO_ROOT, "static/css/styles.css")) as f:
        css = f.read()
    tokens = {}
    for look in LOOKS:
        block = re.search(rf'^\.look\[data-look="{look}"\] \{{(.*?)^\}}', css, re.S | re.M).group(1)
        names = set(re.findall(r"^\s*(--[\w-]+):", block, re.M))
        tokens[look] = {n for n in names if not n.startswith("--party-")} - OWN
    assert all(t == tokens["standard"] for t in tokens.values()), tokens
