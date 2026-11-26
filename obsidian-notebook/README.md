# Obsidian notebook (arch-mobile)

Runs the python and julia blocks of an Obsidian note on the phone, through the same
Neovim notebook code (`lua/config/notebook`) that runs them when a note is saved in
Neovim. Statuses, printed output and plots come back into the note.

```
Obsidian plugin ──GET /run──▶ server (FastAPI, Termux, 127.0.0.1:7321)
  X-Notebook-Secret               │ nvim -l lua/config/notebook/remote.lua <note>
  X-Notebook-Path (vault-relative,│   runs the blocks exactly like :w in Neovim,
     percent-encoded)             │   never writes the note
  X-Notebook-Line (optional)      ▼
◀── {content, images, messages} ──┘
the plugin writes the plots into the vault, then the new text into the note
```

- **Auto-run:** when Obsidian saves a note whose code changed, its blocks run.
  Prose edits, and the outputs a run inserts, do not trigger a run.
- **Run to here:** each block gets a button. It runs every block up to and
  including that one (python and julia each count their own blocks).
- **Outputs:** in live preview and reading view, a block's plots and printed text
  show as one green-tinted box under it. The **Output** button on the left of the
  bar hides or shows it. With "Show output after a run" on (the default), a
  block's own Run to here shows its output again when the run is done. The
  notebook's comment markers stay in the file (so Neovim keeps working) and only
  show in source mode.
- **Errors:** a block that fails gets an error block in the note, holding the
  exception and the stack from the block's own frames down (python and julia).
  It shows as a red-tinted box: collapsed to the exception, open for the stack.
  The next run of that block replaces or removes it.
- **Plots:** copied into `_notebook/session-<hash>/` in the vault (setting
  "Plot folder"), because Obsidian cannot read Termux's data directory. Plots of
  blocks that are gone are deleted.
- **Notices:** a failing block, an unreachable server or a wrong secret also shows
  as an Obsidian notice.
- **Commands:** run all code blocks, run up to the block at the cursor, toggle
  auto-run. They can go on the mobile toolbar.

## Termux setup

```sh
pkg install neovim python uv nodejs
termux-setup-storage            # lets Termux read the vault in shared storage
```

The config must be this repo on the `arch-mobile` branch (`~/.config/nvim`), since
the server loads `lua/config/notebook` from it.

Notes on the phone:

- **FastAPI** needs `pydantic-core`, a Rust extension without Android wheels. If
  `pip install` fails building it, `pkg install rust` first.
- **Python blocks** run in a uv project per note, and imports are added with
  `uv add`. Packages without Android wheels, such as numpy and matplotlib, get built
  from source on the first run, which is slow and may need `pkg install` build
  dependencies.
- **Julia blocks** need a `julia` on PATH. Termux has no julia package, so it would
  be a wrapper around a proot-distro install that can see the Termux home.
- **Julia speed:** julia keeps no process between runs, so changing a julia block
  reruns every julia block from the top of the note. Unchanged blocks are cached.
  Python state is cached per block.

## Server

```sh
cd ~/.config/nvim/obsidian-notebook/server
pip install fastapi uvicorn          # or: uv sync
NOTEBOOK_SECRET='pick-a-secret' \
NOTEBOOK_VAULT=~/storage/shared/Documents/Notes \
python -m notebook_server            # or: uv run python -m notebook_server
```

| Variable           | Default    | Meaning                                         |
| ------------------ | ---------- | ----------------------------------------------- |
| `NOTEBOOK_SECRET`  | (required) | Shared secret the plugin sends                  |
| `NOTEBOOK_VAULT`   | (required) | The vault folder as Termux sees it              |
| `NOTEBOOK_NVIM`    | `nvim`     | Neovim binary                                   |
| `NOTEBOOK_CONFIG`  | this repo  | Neovim config holding `lua/config/notebook`     |
| `NOTEBOOK_TIMEOUT` | `900`      | Seconds one run may take before it is killed    |

`--port` (default 7321) and `--host` (default 127.0.0.1) are flags. Check it with:

```sh
curl -s -H "X-Notebook-Secret: $NOTEBOOK_SECRET" http://127.0.0.1:7321/health
# {"ok":true,"secret_ok":true}
```

### Starting the server automatically

Obsidian cannot start it: on Android a plugin runs inside Obsidian's WebView,
which cannot start processes, and Termux only takes commands
(`RUN_COMMAND`) from apps that hold its permission, which Obsidian does not.
Start it with the phone instead, through
[Termux:Boot](https://wiki.termux.com/wiki/Termux:Boot) (install it, open it
once):

```sh
mkdir -p ~/.termux/boot
cat > ~/.termux/boot/notebook-server <<'SH'
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
cd ~/.config/nvim/obsidian-notebook/server
NOTEBOOK_SECRET='pick-a-secret' NOTEBOOK_VAULT=~/storage/shared/Documents/Notes \
  python -m notebook_server >> ~/notebook-server.log 2>&1
SH
chmod +x ~/.termux/boot/notebook-server
```

> **Android may kill the server in the background.** Android 12+ stops "phantom"
> child processes of background apps. On Android 14+ turn on **Developer options
> → Disable child process restrictions**; on Android 12–13 run
> `adb shell settings put global settings_enable_monitor_phantom_procs false`
> (or `adb shell device_config put activity_manager max_phantom_processes 2147483647`).
> Also exempt Termux from battery optimization. Without this, runs fail with
> "server not reachable" after the phone has been idle.

## Plugin

`main.js` is committed, so installing is a copy:

```sh
dest=~/storage/shared/Documents/Notes/.obsidian/plugins/notebook-runner
mkdir -p "$dest"
cp ~/.config/nvim/obsidian-notebook/plugin/{main.js,manifest.json,styles.css} "$dest"/
```

Then in Obsidian, enable **Notebook Runner** under Community plugins, enter the
secret in its settings and press **Test**.

To rebuild after changing `src/`: `npm install && npm run build` in `plugin/`.

## Tests

```sh
cd obsidian-notebook/server && uv run --group dev pytest   # NOTEBOOK_SLOW_TESTS=1 adds real matplotlib
cd obsidian-notebook/plugin && npm install && npm test && npm run typecheck
```

- **Server unit tests:** a fake nvim covers auth, path checks, timeouts and the
  plot allowlist.
- **Server integration tests:** these go through real nvim, python and julia, with
  Neovim's data directory pointed at a temp dir so the real caches are untouched.
  They need nvim and uv; the julia ones need julia.
- **Plugin tests:** they cover block finding, run to here, plot links, the line
  diff the editor applies, the run queue and auto-run. `test/e2e.test.ts` starts
  the real server and runs notes through the plugin's `runNote`.
