"""Run the Neovim markdown notebook on a note for the Obsidian plugin.

Each run starts a headless Neovim on lua/config/notebook/remote.lua, which runs
the python and julia blocks of the note exactly as saving it in Neovim does and
reports the resulting text. The note itself is never written here: the plugin
applies the text through Obsidian, along with the plots, which it stores in the
vault (Obsidian cannot read Termux's data directory).
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import os
import re
import signal
import tempfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote

# obsidian-notebook/server/notebook_server/core.py -> the Neovim config root
DEFAULT_CONFIG_DIR = Path(__file__).resolve().parents[3]
DRIVER = Path("lua/config/notebook/remote.lua")

# Extra time the driver gets past its own timeout to report before it is killed
KILL_GRACE_S = 30.0

IMAGE_OPEN = "<!-- notebook-output -->"
IMAGE_CLOSE = "<!-- /notebook-output -->"
IMAGE_LINE = re.compile(r"^!\[\]\((.+)\)$")

# Where each language keeps its sessions under Neovim's data directory, and the
# prefix its plots get in the vault (block hashes of the two can collide)
IMAGE_ROOTS = {"py": "notebook", "jl": "notebook_julia"}

LEVELS = {4: "error", 3: "warn"}


class RequestError(Exception):
    """A failure the client should see as `status` with `message`."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


@dataclass(frozen=True)
class Config:
    secret: str
    vault: Path
    nvim: str = "nvim"
    config_dir: Path = DEFAULT_CONFIG_DIR
    timeout: float = 900.0

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> Config:
        env = dict(os.environ if env is None else env)
        secret = env.get("NOTEBOOK_SECRET", "")
        vault = env.get("NOTEBOOK_VAULT", "")
        if not secret:
            raise ValueError("NOTEBOOK_SECRET is not set")
        if not vault:
            raise ValueError("NOTEBOOK_VAULT is not set (the vault folder as Termux sees it)")
        vault_path = Path(vault).expanduser().resolve()
        if not vault_path.is_dir():
            raise ValueError(f"NOTEBOOK_VAULT is not a directory: {vault_path}")
        return cls(
            secret=secret,
            vault=vault_path,
            nvim=env.get("NOTEBOOK_NVIM", "nvim"),
            config_dir=Path(env.get("NOTEBOOK_CONFIG", DEFAULT_CONFIG_DIR)).expanduser().resolve(),
            timeout=float(env.get("NOTEBOOK_TIMEOUT", "900")),
        )


def check_secret(config: Config, given: str | None) -> None:
    if not given or not hmac.compare_digest(given.encode(), config.secret.encode()):
        raise RequestError(401, "wrong or missing X-Notebook-Secret")


def resolve_note(config: Config, header: str | None) -> Path:
    """The note named by X-Notebook-Path: vault-relative and percent-encoded,
    since header values cannot carry non-ASCII names."""
    if not header:
        raise RequestError(400, "missing X-Notebook-Path")
    rel = unquote(header)
    if "\0" in rel or Path(rel).is_absolute():
        raise RequestError(400, "X-Notebook-Path must be relative to the vault")
    note = (config.vault / rel).resolve()
    if not note.is_relative_to(config.vault):
        raise RequestError(403, "X-Notebook-Path leaves the vault")
    if note.suffix.lower() not in (".md", ".markdown"):
        raise RequestError(400, "X-Notebook-Path is not a markdown file")
    if not note.is_file():
        raise RequestError(404, f"no such note: {rel}")
    return note


def parse_line(header: str | None) -> int | None:
    """X-Notebook-Line: 0-based line of the last block to run (its closing fence)."""
    if header is None or header == "":
        return None
    try:
        line = int(header)
    except ValueError:
        raise RequestError(400, "X-Notebook-Line must be an integer") from None
    if line < 0:
        raise RequestError(400, "X-Notebook-Line must not be negative")
    return line


def collect_images(content: str, data_dir: Path, session: str) -> list[dict[str, str]]:
    """Plots the note links to, read for the plugin to store in the vault.

    Only images inside notebook-output blocks that live in this note's session
    directories are read, so a request cannot pull other files off the device.
    """
    folder = f"session-{session}"
    roots = {tag: (data_dir / sub / folder).resolve() for tag, sub in IMAGE_ROOTS.items()}
    images, seen = [], set()
    inside = False
    for line in content.split("\n"):
        if line == IMAGE_OPEN:
            inside = True
            continue
        if line == IMAGE_CLOSE:
            inside = False
            continue
        match = inside and IMAGE_LINE.match(line)
        if not match or match.group(1) in seen:
            continue
        src = match.group(1)
        path = Path(src)
        if not path.is_absolute() or path.suffix.lower() != ".png":
            continue
        real = path.resolve()
        for tag, root in roots.items():
            if real.parent == root and real.is_file():
                seen.add(src)
                images.append(
                    {
                        "path": src,
                        "name": f"{tag}-{real.name}",
                        "data": base64.b64encode(real.read_bytes()).decode("ascii"),
                    }
                )
                break
    return images


def _kill_group(pid: int) -> None:
    # The driver runs in its own session, so this also takes down uv, python and
    # julia processes it left behind (a timed out block, say)
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _tail(text: str, lines: int = 15) -> str:
    return "\n".join(text.strip().splitlines()[-lines:])


async def run_driver(config: Config, note: Path, until_line: int | None) -> dict:
    """Run remote.lua on `note` and return its raw result."""
    driver = config.config_dir / DRIVER
    if not driver.is_file():
        raise RequestError(500, f"notebook driver not found: {driver}")
    with tempfile.TemporaryDirectory(prefix="notebook-run-") as tmp:
        out = Path(tmp) / "result.json"
        log = Path(tmp) / "nvim.log"
        cmd = [
            config.nvim,
            "-n",
            "-i",
            "NONE",
            "-u",
            "NONE",
            "--cmd",
            "lua vim.opt.rtp:prepend(vim.env.NOTEBOOK_NVIM_CONFIG)",
            "-l",
            str(driver),
            str(note),
            str(out),
            "-" if until_line is None else str(until_line),
            str(int(config.timeout * 1000)),
        ]
        env = {**os.environ, "NOTEBOOK_NVIM_CONFIG": str(config.config_dir)}
        with log.open("wb") as log_file:
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=log_file,
                    stderr=log_file,
                    env=env,
                    cwd=note.parent,
                    start_new_session=True,
                )
            except OSError as err:
                raise RequestError(500, f"could not start {config.nvim}: {err}") from None
            try:
                await asyncio.wait_for(proc.wait(), config.timeout + KILL_GRACE_S)
            except asyncio.TimeoutError:
                _kill_group(proc.pid)
                await proc.wait()
                raise RequestError(504, f"run timed out after {config.timeout:.0f}s") from None
            finally:
                _kill_group(proc.pid)
        if not out.is_file():
            detail = _tail(log.read_text(errors="replace"))
            raise RequestError(500, f"nvim exited with {proc.returncode} without a result\n{detail}".strip())
        result = json.loads(out.read_text())
    if not result.get("ok"):
        raise RequestError(500, f"notebook driver failed: {result.get('error', 'unknown error')}")
    return result


async def run_note(config: Config, note: Path, until_line: int | None) -> dict:
    """The /run response for a note: its new text, plots and notifications."""
    result = await run_driver(config, note, until_line)
    content = result["content"]
    session = result["session"]
    return {
        "ok": True,
        "content": content,
        "folder": f"session-{session}",
        "images": collect_images(content, Path(result["data_dir"]), session),
        "messages": [
            {"level": LEVELS.get(m.get("level"), "info"), "text": m.get("text", "")}
            for m in result.get("messages") or []
        ],
        "ran": result.get("ran") or {},
    }
