"""The HTTP layer, with a fake nvim standing in for the notebook run."""

import json
from dataclasses import replace
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from conftest import PNG
from notebook_server.app import create_app

HEADERS = {"X-Notebook-Secret": "s3cret", "X-Notebook-Path": "Folder/Note.md"}


@pytest.fixture
def note(vault):
    path = vault / "Folder" / "Note.md"
    path.write_text("```python\nprint(1)\n```\n")
    return path


@pytest.fixture
def client(fake_config):
    return TestClient(create_app(fake_config))


def test_health_reports_whether_the_secret_matches(client):
    assert client.get("/health").json() == {"ok": True, "secret_ok": None}
    assert client.get("/health", headers={"X-Notebook-Secret": "s3cret"}).json()["secret_ok"] is True
    assert client.get("/health", headers={"X-Notebook-Secret": "nope"}).json()["secret_ok"] is False


def test_run_returns_the_new_text_and_messages(client, note, monkeypatch, tmp_path):
    args_file = tmp_path / "args.json"
    monkeypatch.setenv("FAKE_NVIM_ARGS", str(args_file))
    res = client.get("/run", headers=HEADERS)
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["content"] == note.read_text() + "<!-- ran until - -->\n"
    assert body["folder"] == "session-0123456789ab"
    assert body["images"] == []
    assert body["ran"] == {"python": 1, "julia": 0}
    assert body["messages"] == [
        {"level": "error", "text": "notebook: block 1 failed\nValueError: boom"},
        {"level": "warn", "text": "notebook: uv add foo failed"},
        {"level": "info", "text": "notebook: activated"},
    ]
    # the server never writes the note: Obsidian applies the text itself
    assert note.read_text() == "```python\nprint(1)\n```\n"

    called = json.loads(args_file.read_text())
    argv = called["argv"]
    assert argv[:6] == ["-n", "-i", "NONE", "-u", "NONE", "--cmd"]
    assert argv[argv.index("-l") + 1].endswith("lua/config/notebook/remote.lua")
    assert argv[argv.index("-l") + 2] == str(note.resolve())
    assert called["config"]  # rtp is prepended from this env var


def test_run_to_line_is_passed_through(client, note):
    res = client.get("/run", headers={**HEADERS, "X-Notebook-Line": "2"})
    assert res.json()["content"].endswith("<!-- ran until 2 -->\n")


def test_images_of_the_session_are_returned(client, note, monkeypatch, tmp_path):
    data = tmp_path / "data"
    session = data / "notebook" / "session-0123456789ab"
    session.mkdir(parents=True)
    (session / "aaaaaaaaaaaa-1.png").write_bytes(PNG)
    note.write_text(f"<!-- notebook-output -->\n![]({session}/aaaaaaaaaaaa-1.png)\n<!-- /notebook-output -->\n")
    monkeypatch.setenv("FAKE_NVIM_DATA", str(data))
    images = client.get("/run", headers=HEADERS).json()["images"]
    assert [i["name"] for i in images] == ["py-aaaaaaaaaaaa-1.png"]


def test_unicode_path_header(client, vault):
    (vault / "Folder" / "Bröd.md").write_text("# hi\n")
    res = client.get("/run", headers={**HEADERS, "X-Notebook-Path": quote("Folder/Bröd.md")})
    assert res.status_code == 200


@pytest.mark.parametrize(
    ("headers", "status", "error"),
    [
        ({"X-Notebook-Path": "Folder/Note.md"}, 401, "X-Notebook-Secret"),
        ({**HEADERS, "X-Notebook-Secret": "wrong"}, 401, "X-Notebook-Secret"),
        ({"X-Notebook-Secret": "s3cret"}, 400, "X-Notebook-Path"),
        ({**HEADERS, "X-Notebook-Path": "../x.md"}, 403, "leaves the vault"),
        ({**HEADERS, "X-Notebook-Path": "Folder/Other.md"}, 404, "no such note"),
        ({**HEADERS, "X-Notebook-Line": "x"}, 400, "X-Notebook-Line"),
    ],
)
def test_request_errors(client, note, headers, status, error):
    res = client.get("/run", headers=headers)
    assert res.status_code == status
    assert res.json()["ok"] is False
    assert error in res.json()["error"]


def test_nvim_crash_is_a_500_with_its_output(client, note, monkeypatch):
    monkeypatch.setenv("FAKE_NVIM_MODE", "crash")
    res = client.get("/run", headers=HEADERS)
    assert res.status_code == 500
    assert "exited with 3" in res.json()["error"]
    assert "E5113: something broke" in res.json()["error"]


def test_driver_error_is_a_500(client, note, monkeypatch):
    monkeypatch.setenv("FAKE_NVIM_MODE", "driver-error")
    res = client.get("/run", headers=HEADERS)
    assert res.status_code == 500
    assert "remote.lua:12: boom" in res.json()["error"]


def test_hung_run_is_killed(fake_config, note, monkeypatch):
    import notebook_server.core as core

    monkeypatch.setattr(core, "KILL_GRACE_S", 0.5)
    monkeypatch.setenv("FAKE_NVIM_MODE", "sleep")
    client = TestClient(create_app(replace(fake_config, timeout=0.5)))
    res = client.get("/run", headers=HEADERS)
    assert res.status_code == 504
    assert "timed out" in res.json()["error"]


def test_missing_nvim_is_a_500(fake_config, note):
    client = TestClient(create_app(replace(fake_config, nvim="/nonexistent/nvim")))
    res = client.get("/run", headers=HEADERS)
    assert res.status_code == 500
    assert "could not start" in res.json()["error"]
