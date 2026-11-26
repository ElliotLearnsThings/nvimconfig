import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AutoRun,
  type HttpResponse,
  type RunDeps,
  Reveals,
  RunQueue,
  applyChanges,
  codeSignature,
  diffText,
  findCodeBlocks,
  formatMessage,
  joinVault,
  covers,
  errorSummary,
  outputCells,
  linkTarget,
  parseRunResponse,
  placeImages,
  runNote,
  statusAfter,
  statusKind,
  untilLineForCursor,
} from "../src/core.ts";

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const NOTE = [
  "# Note", //                         0
  "```python", //                      1
  "x = 1", //                          2
  "```", //                            3
  "<!-- notebook-status: ok (0.4s) -->", // 4
  "<!-- notebook-stdout -->", //       5
  "![answer]", //                      6
  "```text", //                        7
  "1", //                              8
  "```", //                            9
  "<!-- /notebook-stdout -->", //      10
  "", //                               11
  "~~~ julia {.numberLines}", //       12
  "println(2)", //                     13
  "~~~", //                            14
  "", //                               15
  "````py", //                         16
  "```", //                            17
  "inner fence is code", //            18
  "````", //                           19
  "```js", //                          20
  "console.log(3)", //                 21
  "```", //                            22
].join("\n");

describe("findCodeBlocks", () => {
  it("finds python and julia blocks with their fence lines", () => {
    assert.deepEqual(findCodeBlocks(NOTE), [
      { lang: "python", code: "x = 1", startLine: 1, endLine: 3 },
      { lang: "julia", code: "println(2)", startLine: 12, endLine: 14 },
      { lang: "python", code: "```\ninner fence is code", startLine: 16, endLine: 19 },
    ]);
  });

  it("takes the language case-insensitively and accepts jl", () => {
    const blocks = findCodeBlocks("```Python\na\n```\n```JL\nb\n```\n");
    assert.deepEqual(
      blocks.map((b) => b.lang),
      ["python", "julia"],
    );
  });

  it("runs an unclosed block to the end of the note", () => {
    assert.deepEqual(findCodeBlocks("text\n```python\nx = 1\ny = 2\n"), [
      { lang: "python", code: "x = 1\ny = 2", startLine: 1, endLine: 3 },
    ]);
  });

  it("does not take a backtick fence with backticks in its info string", () => {
    assert.deepEqual(findCodeBlocks("```python `x`\nnot code\n```\n"), []);
  });
});

describe("statuses", () => {
  const lines = NOTE.split("\n");
  it("reads the status comment under a block", () => {
    assert.equal(statusAfter(lines, 3), "ok (0.4s)");
    assert.equal(statusAfter(lines, 14), null);
    assert.equal(statusAfter(lines, 22), null);
  });

  it("classifies statuses", () => {
    assert.equal(statusKind("ok (cached)"), "ok");
    assert.equal(statusKind("failed: ValueError: boom"), "failed");
    assert.equal(statusKind("skipped (block 1 failed)"), "skipped");
    assert.equal(statusKind("running..."), "running");
    assert.equal(statusKind("setting up environment..."), "running");
  });
});

describe("untilLineForCursor", () => {
  it("is the closing fence of the block the cursor is in", () => {
    assert.equal(untilLineForCursor(NOTE, 1), 3);
    assert.equal(untilLineForCursor(NOTE, 2), 3);
    assert.equal(untilLineForCursor(NOTE, 13), 14);
  });

  it("falls back to the nearest block above the cursor", () => {
    assert.equal(untilLineForCursor(NOTE, 8), 3);
    assert.equal(untilLineForCursor(NOTE, 15), 14);
  });

  it("is null above the first block", () => {
    assert.equal(untilLineForCursor(NOTE, 0), null);
  });
});

describe("outputCells", () => {
  const PLOT = "/termux/nvim/notebook/session-abc/0123456789ab-1.png";
  const text = [
    "```python", //                              0
    "plt.show(); print(1)", //                   1
    "```", //                                    2
    "<!-- notebook-status: ok (0.4s) -->", //    3
    "<!-- notebook-output -->", //               4
    `![](${PLOT})`, //                           5
    "<!-- /notebook-output -->", //              6
    "<!-- notebook-stdout -->", //               7
    "![answer]", //                              8
    "```text", //                                9
    "1", //                                      10
    "two", //                                    11
    "```", //                                    12
    "<!-- /notebook-stdout -->", //              13
    "", //                                       14
    "```julia", //                               15
    "x = 1", //                                  16
    "```", //                                    17
    "<!-- notebook-status: failed: boom -->", // 18
    "", //                                       19
    "```python", //                              20
    "y = 2", //                                  21
    "```", //                                    22
    "prose", //                                  23
  ].join("\n");
  const lines = text.split("\n");
  const cells = outputCells(lines, findCodeBlocks(text));

  it("collects status, plots and printed output under each block", () => {
    assert.equal(cells.length, 2, "the last block has nothing under it");
    const [first, second] = cells;
    assert.equal(first.endLine, 2);
    assert.equal(first.status, "ok (0.4s)");
    assert.deepEqual([first.from, first.to], [3, 13]);
    assert.deepEqual(first.images, [PLOT]);
    assert.equal(first.text, "1\ntwo");
    assert.equal(first.error, null);
    assert.deepEqual(
      [...first.kinds].sort((a, b) => a[0] - b[0]),
      [
        [3, "marker"],
        [4, "marker"],
        [5, "image"],
        [6, "marker"],
        [7, "marker"],
        [8, "marker"],
        [9, "fence"],
        [10, "text"],
        [11, "text"],
        [12, "fence"],
        [13, "marker"],
      ],
    );
    assert.deepEqual([second.from, second.to, second.status, second.text, second.error], [18, 18, "failed: boom", null, null]);
  });

  it("starts with the printed output when there is no plot", () => {
    const only = ["```py", "print(1)", "```", "<!-- notebook-stdout -->", "![answer]", "````text", "has ``` inside", "````", "<!-- /notebook-stdout -->"];
    const [cell] = outputCells(only, findCodeBlocks(only.join("\n")));
    assert.equal(cell.text, "has ``` inside");
    assert.equal(cell.status, null);
  });

  it("reads the error block written under a failed block", () => {
    const failed = [
      "```python", //                                   0
      "1 / 0", //                                       1
      "```", //                                         2
      "<!-- notebook-status: failed: ZeroDivisionError: division by zero -->", // 3
      "<!-- notebook-error -->", //                     4
      "```text", //                                     5
      "Traceback (most recent call last):", //          6
      "  block line 1, in <module>", //                 7
      "ZeroDivisionError: division by zero", //         8
      "```", //                                         9
      "<!-- /notebook-error -->", //                    10
      "after", //                                       11
    ];
    const [cell] = outputCells(failed, findCodeBlocks(failed.join("\n")));
    assert.deepEqual([cell.from, cell.to], [3, 10]);
    assert.equal(cell.error, failed.slice(6, 9).join("\n"));
    assert.equal(cell.text, null);
    assert.deepEqual(
      [4, 5, 6, 9, 10].map((l) => cell.kinds.get(l)),
      ["marker", "fence", "error", "fence", "marker"],
    );
  });

  it("ignores an unclosed output block", () => {
    const broken = ["```py", "x", "```", "<!-- notebook-output -->", "![](a.png)"];
    assert.deepEqual(outputCells(broken, findCodeBlocks(broken.join("\n"))), []);
  });
});

describe("errorSummary", () => {
  it("is the exception of a python traceback", () => {
    assert.equal(errorSummary("Traceback (most recent call last):\n  block line 1, in <module>\nValueError: boom\n"), "ValueError: boom");
  });
  it("is the first line of a julia error", () => {
    assert.equal(errorSummary("DomainError with -1.0:\nsqrt was called...\nStacktrace:\n [1] top-level scope"), "DomainError with -1.0:");
  });
  it("falls back for an empty error", () => {
    assert.equal(errorSummary("\n  \n"), "Error");
  });
});

describe("covers", () => {
  it("includes blocks ending on or before the line, or every block", () => {
    assert.ok(covers(undefined, 99));
    assert.ok(covers(5, 5));
    assert.ok(!covers(5, 6));
  });
});

describe("codeSignature", () => {
  it("ignores prose and outputs", () => {
    const withOutput = NOTE.replace("1\n```\n<!-- /notebook-stdout -->", "999\n```\n<!-- /notebook-stdout -->");
    assert.equal(codeSignature(withOutput), codeSignature(NOTE));
    assert.equal(codeSignature(NOTE.replace("# Note", "# Renamed")), codeSignature(NOTE));
  });

  it("changes with the code", () => {
    assert.notEqual(codeSignature(NOTE.replace("x = 1", "x = 2")), codeSignature(NOTE));
  });

  it("is empty without runnable blocks", () => {
    assert.equal(codeSignature("# just prose\n```js\nx\n```\n"), "");
  });
});

describe("plots", () => {
  it("joins vault paths", () => {
    assert.equal(joinVault("/_notebook/", "session-abc"), "_notebook/session-abc");
    assert.equal(joinVault("", "session-abc", "py-a.png"), "session-abc/py-a.png");
  });

  it("encodes link targets", () => {
    assert.equal(linkTarget("My Plots (old)/Ö.png"), "My%20Plots%20%28old%29/%C3%96.png");
  });

  it("points plot links at vault copies", () => {
    const src = "/data/data/com.termux/files/home/.local/share/nvim/notebook/session-abc/0123456789ab-1.png";
    const content = ["```python", "plt.show()", "```", "<!-- notebook-output -->", `![](${src})`, "<!-- /notebook-output -->"].join(
      "\n",
    );
    const placed = placeImages(content, [{ path: src, name: "py-0123456789ab-1.png", data: PNG_B64 }], "My Plots/session-abc");
    assert.ok(placed.content.includes("![](My%20Plots/session-abc/py-0123456789ab-1.png)"));
    assert.ok(!placed.content.includes(src));
    assert.equal(placed.files.length, 1);
    assert.equal(placed.files[0].vaultPath, "My Plots/session-abc/py-0123456789ab-1.png");
    assert.deepEqual(Array.from(placed.files[0].data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  });
});

describe("diffText", () => {
  const cases: [string, string, string][] = [
    ["same", "a\nb", "a\nb"],
    ["insert in the middle", "a\nc", "a\nb\nc"],
    ["insert at the start", "b\nc", "a\nb\nc"],
    ["insert at the end", "a\nb", "a\nb\nc"],
    ["insert after a trailing newline", "a\nb\n", "a\nb\nc\n"],
    ["delete the last line", "a\nb", "a"],
    ["delete the last lines", "a\nb\nc\nd", "a\nb"],
    ["delete the first line", "a\nb", "b"],
    ["replace everything", "a\nb", "x\ny\nz"],
    ["empty to text", "", "a\nb"],
    ["text to empty", "a\nb", ""],
    ["drop the trailing newline", "a\nb\n", "a\nb"],
    ["add a trailing newline", "a\nb", "a\nb\n"],
  ];
  for (const [name, before, after] of cases) {
    it(name, () => assert.equal(applyChanges(before, diffText(before, after)), after));
  }

  it("touches only the lines a run changes", () => {
    const before = "```python\nprint(1)\n```\nprose\n```python\nprint(2)\n```\nend";
    const after = before
      .replace("print(1)\n```\n", "print(1)\n```\n<!-- notebook-status: ok (0.1s) -->\n")
      .replace("print(2)\n```\n", "print(2)\n```\n<!-- notebook-status: ok (0.1s) -->\n");
    const changes = diffText(before, after);
    assert.equal(changes.length, 2);
    for (const c of changes) assert.equal(c.from, c.to, "pure insertions");
    assert.equal(applyChanges(before, changes), after);
  });

  it("round-trips random edits", () => {
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const vocab = ["a", "b", "c", "", "```python", "```", "<!-- x -->"];
    const randomText = () =>
      Array.from({ length: rand(12) }, () => vocab[rand(vocab.length)]).join("\n") + (rand(2) ? "\n" : "");
    for (let k = 0; k < 2000; k++) {
      const before = randomText();
      const lines = before.split("\n");
      for (let e = rand(4); e > 0; e--) {
        const at = rand(lines.length + 1);
        if (rand(2)) lines.splice(at, 0, vocab[rand(vocab.length)]);
        else lines.splice(at, 1);
      }
      const after = lines.join("\n");
      const changes = diffText(before, after);
      assert.equal(applyChanges(before, changes), after, JSON.stringify({ before, after }));
      for (let i = 1; i < changes.length; i++) assert.ok(changes[i].from >= changes[i - 1].to, "sorted, no overlap");
    }
  });
});

describe("formatMessage", () => {
  it("keeps short messages", () => {
    assert.equal(formatMessage("notebook: block 1 failed\nValueError: boom\n"), "notebook: block 1 failed\nValueError: boom");
  });

  it("keeps the first line and the end of a long traceback", () => {
    const lines = ["notebook: block 2 failed", ...Array.from({ length: 30 }, (_, i) => `  frame ${i}`), "ValueError: boom"];
    const out = formatMessage(lines.join("\n")).split("\n");
    assert.equal(out[0], "notebook: block 2 failed");
    assert.equal(out[1], "…");
    assert.equal(out[out.length - 1], "ValueError: boom");
    assert.equal(out.length, 10);
  });
});

describe("parseRunResponse", () => {
  const good = { ok: true, content: "x", folder: "session-abc", images: [], messages: [] };
  it("accepts the server's shape", () => assert.ok(parseRunResponse(good)));
  it("refuses folders and names that could leave the plot folder", () => {
    assert.equal(parseRunResponse({ ...good, folder: "../x" }), null);
    assert.equal(parseRunResponse({ ...good, folder: ".obsidian" }), null);
    assert.equal(parseRunResponse({ ...good, images: [{ path: "/p", name: "a/b.png", data: "" }] }), null);
  });
  it("refuses errors and junk", () => {
    assert.equal(parseRunResponse({ ok: false, error: "x" }), null);
    assert.equal(parseRunResponse(null), null);
    assert.equal(parseRunResponse({ ...good, content: 1 }), null);
  });
});

// ---------------------------------------------------------------------------
// runNote with fakes for Obsidian and the server
// ---------------------------------------------------------------------------

const PY_SRC = "/termux/nvim/notebook/session-0123456789ab/aaaaaaaaaaaa-1.png";
const BEFORE = "```python\nplt.show()\n```\n";
const AFTER_RAW = `\`\`\`python\nplt.show()\n\`\`\`\n<!-- notebook-status: ok (1.0s) -->\n<!-- notebook-output -->\n![](${PY_SRC})\n<!-- /notebook-output -->\n`;
const FOLDER = "_notebook/session-0123456789ab";
const AFTER = AFTER_RAW.replace(PY_SRC, `${FOLDER}/py-aaaaaaaaaaaa-1.png`);

function okResponse(extra: Record<string, unknown> = {}): HttpResponse {
  return {
    status: 200,
    json: {
      ok: true,
      content: AFTER_RAW,
      folder: "session-0123456789ab",
      images: [{ path: PY_SRC, name: "py-aaaaaaaaaaaa-1.png", data: PNG_B64 }],
      messages: [],
      ran: { python: 1, julia: 0 },
      ...extra,
    },
  };
}

function fakes(response: HttpResponse | Error, opts: { editDuringRun?: boolean; files?: string[] } = {}) {
  const log: string[] = [];
  const notices: { message: string; timeout: number }[] = [];
  const files = new Map<string, Uint8Array>((opts.files ?? []).map((p) => [p, new Uint8Array([1])]));
  let text = BEFORE;
  let request: { url: string; headers: Record<string, string> } | null = null;
  const deps: RunDeps = {
    settings: { serverUrl: "http://127.0.0.1:7321/", secret: "s3cret", assetsFolder: "_notebook" },
    http: async (url, headers) => {
      request = { url, headers };
      log.push("http");
      if (opts.editDuringRun) text += "typed while running\n";
      if (response instanceof Error) throw response;
      return response;
    },
    note: {
      save: async () => void log.push("save"),
      read: async () => text,
      apply: async (expected, next) => {
        log.push("apply");
        if (text !== expected) return false;
        text = next;
        return true;
      },
    },
    vault: {
      writeBinary: async (path, data) => {
        log.push(`write ${path}`);
        files.set(path, data);
      },
      list: async (folder) => [...files.keys()].filter((p) => p.startsWith(folder + "/")),
      remove: async (path) => {
        log.push(`remove ${path}`);
        files.delete(path);
      },
    },
    notify: (message, timeout) => void notices.push({ message, timeout }),
    started: (snapshot) => void log.push(`started ${snapshot.length}`),
  };
  return { deps, log, notices, files, text: () => text, request: () => request };
}

describe("runNote", () => {
  it("saves, asks the server, writes the plot, then applies the text", async () => {
    const f = fakes(okResponse());
    assert.equal(await runNote(f.deps, "Folder/Ö note.md"), "applied");
    assert.equal(f.text(), AFTER);
    assert.deepEqual(f.log, [
      "save",
      `started ${BEFORE.length}`,
      "http",
      `write ${FOLDER}/py-aaaaaaaaaaaa-1.png`,
      "apply",
    ]);
    const req = f.request()!;
    assert.equal(req.url, "http://127.0.0.1:7321/run");
    assert.deepEqual(req.headers, {
      "X-Notebook-Secret": "s3cret",
      "X-Notebook-Path": "Folder%2F%C3%96%20note.md",
    });
    assert.deepEqual(f.notices, []);
  });

  it("sends the line to run up to", async () => {
    const f = fakes(okResponse());
    await runNote(f.deps, "Note.md", 2);
    assert.equal(f.request()!.headers["X-Notebook-Line"], "2");
  });

  it("shows errors and warnings from the run", async () => {
    const f = fakes(
      okResponse({
        messages: [
          { level: "error", text: "notebook: block 1 failed\nValueError: boom" },
          { level: "warn", text: "notebook: uv add foo failed" },
          { level: "info", text: "notebook: activated" },
        ],
      }),
    );
    await runNote(f.deps, "Note.md");
    assert.deepEqual(f.notices, [
      { message: "notebook: block 1 failed\nValueError: boom", timeout: 10000 },
      { message: "notebook: uv add foo failed", timeout: 6000 },
    ]);
  });

  it("leaves the note alone when it was edited during the run", async () => {
    const f = fakes(okResponse(), { editDuringRun: true, files: [`${FOLDER}/py-bbbbbbbbbbbb-1.png`] });
    assert.equal(await runNote(f.deps, "Note.md"), "stale");
    assert.equal(f.text(), BEFORE + "typed while running\n");
    assert.match(f.notices[0].message, /changed while it ran/);
    // nothing is pruned when the text was not applied
    assert.ok(f.files.has(`${FOLDER}/py-bbbbbbbbbbbb-1.png`));
  });

  it("prunes plots of blocks that are gone, and nothing else", async () => {
    const f = fakes(okResponse(), {
      files: [`${FOLDER}/py-bbbbbbbbbbbb-1.png`, `${FOLDER}/jl-cccccccccccc-2.png`, `${FOLDER}/my notes.png`],
    });
    await runNote(f.deps, "Note.md");
    assert.deepEqual([...f.files.keys()].sort(), [`${FOLDER}/my notes.png`, `${FOLDER}/py-aaaaaaaaaaaa-1.png`]);
  });

  it("does not apply when nothing changed", async () => {
    const f = fakes({ status: 200, json: { ok: true, content: BEFORE, folder: "session-0123456789ab", images: [], messages: [] } });
    assert.equal(await runNote(f.deps, "Note.md"), "unchanged");
    assert.ok(!f.log.includes("apply"));
  });

  it("reports an unreachable server", async () => {
    const f = fakes(new Error("net::ERR_CONNECTION_REFUSED"));
    assert.equal(await runNote(f.deps, "Note.md"), "failed");
    assert.match(f.notices[0].message, /not reachable at http:\/\/127\.0\.0\.1:7321\/.*Termux/s);
    assert.match(f.notices[0].message, /ERR_CONNECTION_REFUSED/);
    assert.equal(f.text(), BEFORE);
  });

  it("reports server errors", async () => {
    const f = fakes({ status: 401, json: { ok: false, error: "wrong or missing X-Notebook-Secret" } });
    assert.equal(await runNote(f.deps, "Note.md"), "failed");
    assert.equal(f.notices[0].message, "notebook: wrong or missing X-Notebook-Secret");
  });

  it("reports a non-JSON answer", async () => {
    const f = fakes({ status: 502, json: null });
    await runNote(f.deps, "Note.md");
    assert.equal(f.notices[0].message, "notebook: HTTP 502");
  });

  it("asks for the secret before anything else", async () => {
    const f = fakes(okResponse());
    f.deps.settings = { ...f.deps.settings, secret: "" };
    assert.equal(await runNote(f.deps, "Note.md"), "failed");
    assert.match(f.notices[0].message, /secret/);
    assert.deepEqual(f.log, []);
  });
});

describe("RunQueue", () => {
  function controlled() {
    const calls: [string, number | undefined][] = [];
    const waiting: (() => void)[] = [];
    let changes = 0;
    const queue = new RunQueue(
      (path, until) => {
        calls.push([path, until]);
        return new Promise<void>((resolve) => waiting.push(resolve));
      },
      () => changes++,
    );
    const finishNext = async () => {
      waiting.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    };
    return { queue, calls, finishNext, changes: () => changes };
  }

  it("runs one at a time per note and widens what queued meanwhile", async () => {
    const q = controlled();
    const first = q.queue.run("a.md", 3);
    assert.ok(q.queue.isRunning("a.md"));
    await q.queue.run("a.md", 5);
    await q.queue.run("a.md", 4);
    assert.deepEqual(q.calls, [["a.md", 3]]);
    await q.finishNext();
    assert.deepEqual(q.calls, [
      ["a.md", 3],
      ["a.md", 5],
    ]);
    await q.finishNext();
    await first;
    assert.ok(!q.queue.isRunning("a.md"));
    assert.equal(q.queue.current("a.md"), null);
    // started, moved on to the queued run, ended
    assert.equal(q.changes(), 3);
  });

  it("reports what the current run covers", async () => {
    const q = controlled();
    const first = q.queue.run("a.md", 3);
    assert.deepEqual(q.queue.current("a.md"), { until: 3 });
    await q.queue.run("a.md");
    await q.finishNext();
    assert.deepEqual(q.queue.current("a.md"), { until: undefined });
    await q.finishNext();
    await first;
  });

  it("widens to every block when any queued request wants all", async () => {
    const q = controlled();
    const first = q.queue.run("a.md", 3);
    await q.queue.run("a.md");
    await q.queue.run("a.md", 9);
    await q.finishNext();
    assert.deepEqual(q.calls[1], ["a.md", undefined]);
    await q.finishNext();
    await first;
  });

  it("runs different notes side by side", async () => {
    const q = controlled();
    const a = q.queue.run("a.md");
    const b = q.queue.run("b.md");
    assert.equal(q.calls.length, 2);
    await q.finishNext();
    await q.finishNext();
    await Promise.all([a, b]);
  });

  it("keeps going after a failed run", async () => {
    let n = 0;
    const queue = new RunQueue(async () => {
      n++;
      throw new Error("boom");
    }, () => {});
    const original = console.error;
    console.error = () => {};
    try {
      await queue.run("a.md");
      await queue.run("a.md");
    } finally {
      console.error = original;
    }
    assert.equal(n, 2);
    assert.ok(!queue.isRunning("a.md"));
  });
});

describe("Reveals", () => {
  it("reveals the block whose run is done, once", () => {
    const reveals = new Reveals();
    reveals.add("a.md", "block-2", 9);
    assert.deepEqual(reveals.take("b.md", undefined), []);
    assert.deepEqual(reveals.take("a.md", 5), [], "a shorter run does not cover it");
    assert.deepEqual(reveals.take("a.md", 9), ["block-2"]);
    assert.deepEqual(reveals.take("a.md", undefined), [], "already revealed");
  });

  it("keeps blocks a run did not reach for a later run", () => {
    const reveals = new Reveals();
    reveals.add("a.md", "early", 3);
    reveals.add("a.md", "late", 20);
    reveals.add("a.md", "early", 3);
    assert.deepEqual(reveals.take("a.md", 10), ["early"]);
    assert.deepEqual(reveals.take("a.md", undefined), ["late"]);
  });
});

describe("AutoRun", () => {
  it("runs only when the code changed since the note was opened or run", () => {
    const auto = new AutoRun();
    assert.equal(auto.shouldRun("a.md", NOTE), false, "never seen: just remember");
    assert.equal(auto.shouldRun("a.md", NOTE.replace("# Note", "# Prose edit")), false);
    assert.equal(auto.shouldRun("a.md", NOTE.replace("x = 1", "x = 2")), true);
    assert.equal(auto.shouldRun("a.md", NOTE.replace("x = 1", "x = 2")), false, "already run");
  });

  it("does not run a note whose last block was deleted", () => {
    const auto = new AutoRun();
    auto.remember("a.md", "```python\nx\n```\n");
    assert.equal(auto.shouldRun("a.md", "no code left\n"), false);
  });

  it("follows renames", () => {
    const auto = new AutoRun();
    auto.remember("a.md", NOTE);
    auto.rename("a.md", "b.md");
    assert.equal(auto.shouldRun("b.md", NOTE.replace("x = 1", "x = 3")), true);
  });
});
