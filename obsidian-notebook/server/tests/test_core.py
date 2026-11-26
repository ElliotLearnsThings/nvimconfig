import base64
from pathlib import Path
from urllib.parse import quote

import pytest

from conftest import PNG
from notebook_server.core import (
    Config,
    RequestError,
    check_secret,
    collect_images,
    parse_line,
    resolve_note,
)


def config_for(vault: Path) -> Config:
    return Config(secret="s3cret", vault=vault.resolve())


class TestSecret:
    def test_accepts_the_secret(self, vault):
        check_secret(config_for(vault), "s3cret")

    @pytest.mark.parametrize("given", [None, "", "s3cre", "s3cret ", "S3CRET"])
    def test_rejects_anything_else(self, vault, given):
        with pytest.raises(RequestError) as err:
            check_secret(config_for(vault), given)
        assert err.value.status == 401


class TestResolveNote:
    def test_vault_relative_path(self, vault):
        note = vault / "Folder" / "Note.md"
        note.write_text("# hi\n")
        assert resolve_note(config_for(vault), "Folder/Note.md") == note.resolve()

    def test_percent_encoded_unicode_and_spaces(self, vault):
        note = vault / "Folder" / "Öl & Bröd.md"
        note.write_text("# hi\n")
        assert resolve_note(config_for(vault), quote("Folder/Öl & Bröd.md")) == note.resolve()

    @pytest.mark.parametrize(
        ("header", "status"),
        [
            (None, 400),
            ("", 400),
            ("/etc/passwd.md", 400),
            ("../outside.md", 403),
            ("Folder/../../outside.md", 403),
            ("%2E%2E/outside.md", 403),
            ("Folder/notes.txt", 400),
            ("Folder/missing.md", 404),
        ],
    )
    def test_rejects(self, vault, header, status):
        (vault.parent / "outside.md").write_text("secret\n")
        (vault / "Folder" / "notes.txt").write_text("not markdown\n")
        with pytest.raises(RequestError) as err:
            resolve_note(config_for(vault), header)
        assert err.value.status == status

    def test_symlink_out_of_the_vault_is_refused(self, vault):
        outside = vault.parent / "elsewhere.md"
        outside.write_text("secret\n")
        (vault / "link.md").symlink_to(outside)
        with pytest.raises(RequestError) as err:
            resolve_note(config_for(vault), "link.md")
        assert err.value.status == 403


class TestParseLine:
    @pytest.mark.parametrize(("header", "line"), [(None, None), ("", None), ("0", 0), ("42", 42)])
    def test_valid(self, header, line):
        assert parse_line(header) == line

    @pytest.mark.parametrize("header", ["-1", "abc", "4.5"])
    def test_invalid(self, header):
        with pytest.raises(RequestError) as err:
            parse_line(header)
        assert err.value.status == 400


class TestCollectImages:
    def setup_data(self, tmp_path):
        data = tmp_path / "data"
        py = data / "notebook" / "session-abc"
        jl = data / "notebook_julia" / "session-abc"
        other = data / "notebook" / "session-zzz"
        for d in (py, jl, other):
            d.mkdir(parents=True)
        (py / "aaaaaaaaaaaa-1.png").write_bytes(PNG)
        (jl / "aaaaaaaaaaaa-1.png").write_bytes(PNG + b"jl")
        (other / "bbbbbbbbbbbb-1.png").write_bytes(PNG)
        return data, py, jl, other

    def test_reads_images_of_both_languages(self, tmp_path):
        data, py, jl, _ = self.setup_data(tmp_path)
        content = "\n".join(
            [
                "```python",
                "plt.show()",
                "```",
                "<!-- notebook-output -->",
                f"![]({py}/aaaaaaaaaaaa-1.png)",
                "<!-- /notebook-output -->",
                "```julia",
                "plot(x)",
                "```",
                "<!-- notebook-output -->",
                f"![]({jl}/aaaaaaaaaaaa-1.png)",
                "<!-- /notebook-output -->",
            ]
        )
        images = collect_images(content, data, "abc")
        assert [(i["path"], i["name"]) for i in images] == [
            (f"{py}/aaaaaaaaaaaa-1.png", "py-aaaaaaaaaaaa-1.png"),
            (f"{jl}/aaaaaaaaaaaa-1.png", "jl-aaaaaaaaaaaa-1.png"),
        ]
        assert base64.b64decode(images[0]["data"]) == PNG
        assert base64.b64decode(images[1]["data"]) == PNG + b"jl"

    def test_ignores_links_outside_output_blocks_and_sessions(self, tmp_path):
        data, py, _, other = self.setup_data(tmp_path)
        secret = tmp_path / "secret.png"
        secret.write_bytes(b"private")
        content = "\n".join(
            [
                f"![]({py}/aaaaaaaaaaaa-1.png)",  # not in an output block
                "<!-- notebook-output -->",
                f"![]({other}/bbbbbbbbbbbb-1.png)",  # another note's session
                f"![]({secret})",  # anywhere else on the device
                f"![]({py}/../session-zzz/bbbbbbbbbbbb-1.png)",  # escaping the session
                f"![]({py}/missing-1.png)",  # not there
                "![](relative/plot.png)",
                "<!-- /notebook-output -->",
            ]
        )
        assert collect_images(content, data, "abc") == []

    def test_each_image_once(self, tmp_path):
        data, py, _, _ = self.setup_data(tmp_path)
        link = f"![]({py}/aaaaaaaaaaaa-1.png)"
        block = ["<!-- notebook-output -->", link, "<!-- /notebook-output -->"]
        assert len(collect_images("\n".join(block + block), data, "abc")) == 1
