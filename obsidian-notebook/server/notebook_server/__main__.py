"""python -m notebook_server: serve the notebook on localhost (default port 7321).

Configuration comes from the environment:
  NOTEBOOK_SECRET   shared secret the plugin sends (required)
  NOTEBOOK_VAULT    the Obsidian vault folder as Termux sees it (required),
                    e.g. ~/storage/shared/Documents/Notes
  NOTEBOOK_NVIM     nvim binary (default: nvim)
  NOTEBOOK_CONFIG   Neovim config holding lua/config/notebook (default: this repo)
  NOTEBOOK_TIMEOUT  seconds one run may take (default: 900)
"""

from __future__ import annotations

import argparse
import sys

import uvicorn

from .app import create_app
from .core import Config


def main(argv: list[str] | None = None) -> None:
    """Read the environment, then serve until interrupted."""
    parser = argparse.ArgumentParser(prog="notebook_server", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--host", default="127.0.0.1", help="interface to bind (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=7321, help="port (default: 7321)")
    args = parser.parse_args(argv)
    try:
        config = Config.from_env()
    except ValueError as err:
        sys.exit(f"notebook_server: {err}")
    print(f"notebook_server: vault {config.vault}, config {config.config_dir}", file=sys.stderr)
    uvicorn.run(create_app(config), host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
