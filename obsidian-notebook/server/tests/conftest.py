import base64
import sys
from pathlib import Path

import pytest

from notebook_server.core import DEFAULT_CONFIG_DIR, Config

TESTS = Path(__file__).resolve().parent

# 1x1 PNG, used wherever a test needs a real plot file
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
)


@pytest.fixture
def vault(tmp_path):
    root = tmp_path / "vault"
    (root / "Folder").mkdir(parents=True)
    return root


@pytest.fixture
def fake_nvim(tmp_path):
    """An executable that runs fake_nvim.py with this interpreter."""
    wrapper = tmp_path / "fake-nvim"
    wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{TESTS / "fake_nvim.py"}" "$@"\n')
    wrapper.chmod(0o755)
    return str(wrapper)


@pytest.fixture
def fake_config(vault, fake_nvim):
    return Config(secret="s3cret", vault=vault.resolve(), nvim=fake_nvim, config_dir=DEFAULT_CONFIG_DIR, timeout=5)
