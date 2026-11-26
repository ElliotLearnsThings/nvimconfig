"""HTTP face of the notebook server.

GET /run      runs a note. Headers:
                X-Notebook-Secret  shared secret
                X-Notebook-Path    vault-relative note path, percent-encoded
                X-Notebook-Line    optional: 0-based closing-fence line of the last
                                   block to run (run to block); all blocks if absent
              200 {ok, content, folder, images[{path, name, data}], messages[{level, text}], ran}
              4xx/5xx {ok: false, error}
GET /health   {ok, secret_ok}; secret_ok is null without X-Notebook-Secret
"""

from __future__ import annotations

import asyncio
import hmac
from collections import defaultdict
from pathlib import Path

from fastapi import FastAPI, Header
from fastapi.responses import JSONResponse

from .core import Config, RequestError, check_secret, parse_line, resolve_note, run_note


def create_app(config: Config) -> FastAPI:
    """The notebook server for `config`: /health and /run, as described above."""
    app = FastAPI(title="notebook server", docs_url=None, redoc_url=None, openapi_url=None)
    # Two runs of one note would share its session files: queue them instead
    locks: defaultdict[Path, asyncio.Lock] = defaultdict(asyncio.Lock)

    @app.get("/health")
    async def health(x_notebook_secret: str | None = Header(default=None)):
        secret_ok = None
        if x_notebook_secret is not None:
            secret_ok = hmac.compare_digest(x_notebook_secret.encode(), config.secret.encode())
        return {"ok": True, "secret_ok": secret_ok}

    @app.get("/run")
    async def run(
        x_notebook_secret: str | None = Header(default=None),
        x_notebook_path: str | None = Header(default=None),
        x_notebook_line: str | None = Header(default=None),
    ):
        try:
            check_secret(config, x_notebook_secret)
            note = resolve_note(config, x_notebook_path)
            line = parse_line(x_notebook_line)
            async with locks[note]:
                return await run_note(config, note, line)
        except RequestError as err:
            return JSONResponse({"ok": False, "error": err.message}, status_code=err.status)

    return app
