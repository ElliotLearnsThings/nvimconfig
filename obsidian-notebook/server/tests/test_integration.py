"""End to end through the real nvim, lua/config/notebook and remote.lua.

Neovim's data directory is pointed at a temporary one, so these tests get fresh
sessions and never touch the real notebook caches. Python blocks need nvim, uv
and python3 (uv fetches dill once); julia blocks need julia. Nothing here
installs packages: plots come from stand-ins that write a PNG the way
matplotlib or Plots would. NOTEBOOK_SLOW_TESTS=1 adds a real matplotlib run.
"""

import base64
import os
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from conftest import PNG
from notebook_server.app import create_app
from notebook_server.core import DEFAULT_CONFIG_DIR, Config

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not shutil.which("nvim"), reason="needs nvim"),
    pytest.mark.skipif(not shutil.which("uv"), reason="needs uv"),
]
needs_julia = pytest.mark.skipif(not shutil.which("julia"), reason="needs julia")

PNG_B64 = base64.b64encode(PNG).decode()

PY_PLOT = f'''```python
import base64

class plt:  # stands in for matplotlib.pyplot (the notebook rewrites show into savefig)
    @staticmethod
    def savefig(name):
        with open(name, "wb") as f:
            f.write(base64.b64decode("{PNG_B64}"))

    @staticmethod
    def close():
        pass

x = 21
print(x * 2)
plt.show()
```'''

PY_SECOND = '''```python
print("x is still", x)
```'''

PY_FAIL = '''```python
def explode():
    raise ValueError("boom")

explode()
```'''

JL_FAIL = """```julia
println("about to fail")
sqrt(-1.0)
```"""

JL_PLOT = """```julia
struct Dot end  # anything showable as image/png is plotted, like a Plots figure
Base.show(io::IO, ::MIME"image/png", ::Dot) = write(io, UInt8[%s])
println("julia says ", 6 * 7)
Dot()
```""" % ", ".join(f"0x{b:02x}" for b in PNG)


@pytest.fixture
def env(tmp_path, monkeypatch):
    data_home = tmp_path / "xdg-data"
    monkeypatch.setenv("XDG_DATA_HOME", str(data_home))
    vault = tmp_path / "vault"
    (vault / "Folder").mkdir(parents=True)
    config = Config(secret="s3cret", vault=vault.resolve(), config_dir=DEFAULT_CONFIG_DIR, timeout=600)
    return vault, TestClient(create_app(config)), data_home / "nvim"


def write_note(vault: Path, *parts: str) -> Path:
    note = vault / "Folder" / "Note.md"
    note.write_text("# Note\n\n" + "\n\nsome prose\n\n".join(parts) + "\n")
    return note


def closing_fence(text: str, block: int) -> int:
    """0-based line of the closing fence of the block-th (1-based) fenced block."""
    fences = [i for i, line in enumerate(text.split("\n")) if line.startswith("```")]
    return fences[block * 2 - 1]


def run(client, line=None):
    headers = {"X-Notebook-Secret": "s3cret", "X-Notebook-Path": "Folder/Note.md"}
    if line is not None:
        headers["X-Notebook-Line"] = str(line)
    res = client.get("/run", headers=headers)
    assert res.status_code == 200, res.text
    return res.json()


def test_python_output_and_plot_are_injected(env):
    vault, client, data = env
    note = write_note(vault, PY_PLOT, PY_SECOND)
    before = note.read_text()

    body = run(client)

    content = body["content"]
    assert content.count("<!-- notebook-status: ok (") == 2, content
    assert "```text\n42\n```" in content
    assert "```text\nx is still 21\n```" in content  # state carries across blocks

    session = data / "notebook" / body["folder"]
    [image] = body["images"]
    assert image["path"].startswith(str(session) + "/")
    assert f"<!-- notebook-output -->\n![]({image['path']})\n<!-- /notebook-output -->" in content
    assert image["name"].startswith("py-") and image["name"].endswith("-1.png")
    assert base64.b64decode(image["data"]) == PNG

    assert body["ran"] == {"python": 2, "julia": 0}
    assert not [m for m in body["messages"] if m["level"] == "error"]
    assert note.read_text() == before  # only Obsidian writes the note


def test_second_run_is_cached(env):
    vault, client, _ = env
    write_note(vault, PY_PLOT, PY_SECOND)
    first = run(client)
    (vault / "Folder" / "Note.md").write_text(first["content"])

    second = run(client)
    assert second["content"].count("<!-- notebook-status: ok (cached) -->") == 2
    assert [i["name"] for i in second["images"]] == [i["name"] for i in first["images"]]


def test_run_to_line_stops_after_that_block(env):
    vault, client, _ = env
    note = write_note(vault, PY_PLOT, PY_SECOND)

    body = run(client, closing_fence(note.read_text(), 1))

    content = body["content"]
    assert body["ran"] == {"python": 1, "julia": 0}
    assert content.count("<!-- notebook-status:") == 1
    assert "```text\n42\n```" in content
    assert "```text\nx is still" not in content


def test_failure_is_reported_and_later_blocks_skipped(env):
    vault, client, _ = env
    write_note(vault, PY_FAIL, PY_SECOND)

    body = run(client)

    assert "<!-- notebook-status: failed: ValueError: boom -->" in body["content"]
    assert "<!-- notebook-status: skipped (block 1 failed) -->" in body["content"]
    errors = [m["text"] for m in body["messages"] if m["level"] == "error"]
    assert len(errors) == 1
    assert errors[0].startswith("notebook: block 1 failed")
    assert "ValueError: boom" in errors[0]


def test_failure_writes_the_trimmed_stack_into_the_note(env):
    vault, client, _ = env
    note = write_note(vault, PY_FAIL, PY_SECOND)

    content = run(client)["content"]

    expected = (
        "<!-- notebook-status: failed: ValueError: boom -->\n"
        "<!-- notebook-error -->\n"
        "```text\n"
        "Traceback (most recent call last):\n"
        "  block line 4, in <module>\n"
    )
    assert expected in content, content
    assert "  block line 2, in explode\n" in content
    assert "ValueError: boom\n```\n<!-- /notebook-error -->" in content
    assert "_runner.py" not in content  # the runner's own frames are left out
    assert content.count("<!-- notebook-error -->") == 1  # not for the skipped block

    # fixed: its error goes and its output comes; the next block now runs and
    # gets its own error (x is never defined)
    note.write_text(content.replace('    raise ValueError("boom")', '    print("fine")'))
    content = run(client)["content"]
    assert "ValueError" not in content
    assert "```text\nfine\n```" in content
    assert content.count("<!-- notebook-error -->") == 1
    assert "NameError: name 'x' is not defined\n```\n<!-- /notebook-error -->" in content


def test_run_to_line_keeps_the_errors_of_blocks_it_does_not_run(env):
    vault, client, _ = env
    note = write_note(vault, PY_SECOND.replace("x is still", "first"), PY_FAIL)
    note.write_text(run(client)["content"])
    assert "<!-- notebook-error -->" in note.read_text()

    content = run(client, closing_fence(note.read_text(), 1))["content"]
    assert content.count("<!-- notebook-error -->") == 1


@needs_julia
def test_julia_output_and_plot_are_injected(env):
    vault, client, data = env
    write_note(vault, JL_PLOT)

    body = run(client)

    content = body["content"]
    assert "<!-- notebook-status: ok (" in content, body["messages"]
    assert "```text\njulia says 42\n```" in content
    [image] = body["images"]
    assert image["path"].startswith(str(data / "notebook_julia" / body["folder"]) + "/")
    assert image["name"].startswith("jl-")
    assert base64.b64decode(image["data"]) == PNG
    assert body["ran"] == {"python": 0, "julia": 1}


@needs_julia
def test_julia_failure_writes_the_error_into_the_note(env):
    vault, client, _ = env
    write_note(vault, JL_FAIL)

    body = run(client)

    content = body["content"]
    assert "<!-- notebook-status: failed: line 2: DomainError with -1.0: -->" in content, content
    error = content.split("<!-- notebook-error -->\n", 1)[1].split("<!-- /notebook-error -->", 1)[0]
    assert error.startswith("```text\nDomainError with -1.0:\n")
    assert "@ block:2" in error  # the block file's path is replaced
    assert "notebook_julia" not in error


@needs_julia
def test_run_to_line_counts_each_language_separately(env):
    vault, client, _ = env
    note = write_note(vault, PY_PLOT, JL_PLOT, PY_SECOND)

    # up to the julia block: first python block and the julia block, not the last
    body = run(client, closing_fence(note.read_text(), 2))

    assert body["ran"] == {"python": 1, "julia": 1}
    assert "julia says 42" in body["content"]
    assert "```text\nx is still" not in body["content"]
    assert sorted(i["name"][:3] for i in body["images"]) == ["jl-", "py-"]


@pytest.mark.skipif(not os.environ.get("NOTEBOOK_SLOW_TESTS"), reason="set NOTEBOOK_SLOW_TESTS=1")
def test_real_matplotlib(env):
    vault, client, _ = env
    write_note(
        vault,
        "```python\nimport matplotlib.pyplot as plt\nplt.plot([1, 3, 2])\nplt.show()\n```",
    )
    body = run(client)
    [image] = body["images"]
    assert base64.b64decode(image["data"]).startswith(b"\x89PNG")
