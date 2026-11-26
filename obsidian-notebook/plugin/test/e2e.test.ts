// The plugin's runNote against the real server (obsidian-notebook/server), the
// real nvim and the real notebook: checks that both ends agree on the protocol.
// Obsidian is replaced by an in-memory note that is saved to a temporary vault.
// Skipped without uv and nvim; julia blocks are covered by the server's tests.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type RunDeps, runNote } from "../src/core.ts";

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../server");
const SECRET = "e2e-secret";
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function has(cmd: string): boolean {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const skip = !has("uv") || !has("nvim") ? "needs uv and nvim" : false;

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => done(port));
    });
  });
}

const PLOT_BLOCK = [
  "```python",
  "import base64",
  "",
  "class plt:  # stands in for matplotlib.pyplot",
  "    @staticmethod",
  "    def savefig(name):",
  "        with open(name, 'wb') as f:",
  `            f.write(base64.b64decode("${PNG_B64}"))`,
  "",
  "    @staticmethod",
  "    def close():",
  "        pass",
  "",
  "x = 21",
  "print(x * 2)",
  "plt.show()",
  "```",
].join("\n");
const SECOND_BLOCK = '```python\nprint("x is still", x)\n```';

describe("plugin against the real server", { skip, timeout: 180_000 }, () => {
  let root: string;
  let vault: string;
  let url: string;
  let server: ChildProcess;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "notebook-e2e-"));
    vault = join(root, "vault");
    mkdirSync(join(vault, "Folder"), { recursive: true });
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    server = spawn("uv", ["run", "--quiet", "--project", SERVER_DIR, "python", "-m", "notebook_server", "--port", String(port)], {
      env: { ...process.env, NOTEBOOK_SECRET: SECRET, NOTEBOOK_VAULT: vault, XDG_DATA_HOME: join(root, "data") },
      stdio: "ignore",
      detached: true,
    });
    for (let i = 0; ; i++) {
      try {
        if ((await fetch(`${url}/health`)).ok) break;
      } catch {
        // not up yet
      }
      if (i > 600) throw new Error("server did not come up");
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  after(() => {
    if (server?.pid) process.kill(-server.pid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });

  function note(path: string, initial: string, secret = SECRET) {
    const file = join(vault, path);
    let text = initial;
    writeFileSync(file, text);
    const files = new Map<string, Uint8Array>();
    const notices: string[] = [];
    const deps: RunDeps = {
      settings: { serverUrl: url, secret, assetsFolder: "_notebook" },
      http: async (target, headers) => {
        const res = await fetch(target, { headers });
        return { status: res.status, json: await res.json().catch(() => null) };
      },
      note: {
        save: async () => writeFileSync(file, text),
        read: async () => text,
        apply: async (expected, next) => {
          if (text !== expected) return false;
          text = next;
          writeFileSync(file, text);
          return true;
        },
      },
      vault: {
        writeBinary: async (p, data) => void files.set(p, data),
        list: async (folder) => [...files.keys()].filter((p) => p.startsWith(folder + "/")),
        remove: async (p) => void files.delete(p),
      },
      notify: (message) => void notices.push(message),
    };
    return { deps, files, notices, text: () => text, disk: () => readFileSync(file, "utf8") };
  }

  it("runs every block and brings back output and plots", async () => {
    const n = note("Folder/Plots ö.md", `# Plots\n\n${PLOT_BLOCK}\n\nprose\n\n${SECOND_BLOCK}\n`);

    assert.equal(await runNote(n.deps, "Folder/Plots ö.md"), "applied");

    const text = n.text();
    assert.deepEqual(n.notices, []);
    assert.equal(text.match(/<!-- notebook-status: ok \(/g)?.length, 2, text);
    assert.ok(text.includes("```text\n42\n```"));
    assert.ok(text.includes("```text\nx is still 21\n```"));
    const link = /^!\[\]\((_notebook\/session-[0-9a-f]{12}\/py-[0-9a-f]{12}-1\.png)\)$/m.exec(text);
    assert.ok(link, text);
    assert.deepEqual([...n.files.keys()], [link[1]]);
    assert.equal(Buffer.from(n.files.get(link[1])!).toString("base64"), PNG_B64);
    assert.equal(n.disk(), text);

    // a second run only marks the blocks cached, after which nothing changes
    assert.equal(await runNote(n.deps, "Folder/Plots ö.md"), "applied");
    assert.equal(n.text().match(/<!-- notebook-status: ok \(cached\) -->/g)?.length, 2);
    assert.deepEqual([...n.files.keys()], [link[1]]);
    assert.equal(await runNote(n.deps, "Folder/Plots ö.md"), "unchanged");
  });

  it("runs up to a block", async () => {
    const initial = `${PLOT_BLOCK}\n${SECOND_BLOCK}\n`;
    const n = note("Folder/Partial.md", initial);
    const firstClosingFence = PLOT_BLOCK.split("\n").length - 1;

    assert.equal(await runNote(n.deps, "Folder/Partial.md", firstClosingFence), "applied");

    assert.equal(n.text().match(/<!-- notebook-status:/g)?.length, 1);
    assert.ok(n.text().includes("```text\n42\n```"));
    assert.ok(!n.text().includes("```text\nx is still"));
  });

  it("reports a failing block through a notice", async () => {
    const n = note("Folder/Fail.md", '```python\nraise ValueError("boom")\n```\n');
    await runNote(n.deps, "Folder/Fail.md");
    assert.ok(n.text().includes("<!-- notebook-status: failed: ValueError: boom -->"));
    assert.match(n.text(), /<!-- notebook-error -->\n```text\nTraceback \(most recent call last\):\n  block line 1, in <module>\n[\s\S]*ValueError: boom\n```\n<!-- \/notebook-error -->/);
    assert.equal(n.notices.length, 1);
    assert.match(n.notices[0], /^notebook: block 1 failed\n[\s\S]*ValueError: boom$/);
  });

  it("reports a wrong secret", async () => {
    const n = note("Folder/Secret.md", "```python\nprint(1)\n```\n", "wrong");
    assert.equal(await runNote(n.deps, "Folder/Secret.md"), "failed");
    assert.deepEqual(n.notices, ["notebook: wrong or missing X-Notebook-Secret"]);
  });
});
