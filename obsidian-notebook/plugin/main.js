// Built from src/ by esbuild (npm run build). Do not edit.
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main.ts
var main_exports = {};
__export(main_exports, {
  default: () => NotebookPlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian3 = require("obsidian");

// src/core.ts
var DEFAULT_SETTINGS = {
  serverUrl: "http://127.0.0.1:7321",
  secret: "",
  assetsFolder: "_notebook",
  autoRun: true,
  autoRunDelayMs: 500,
  showButtons: true,
  revealOnRun: true
};
var MIN_AUTO_RUN_DELAY_MS = 200;
var ERROR_MS = 1e4;
var WARN_MS = 6e3;
var LANGS = { python: "python", py: "python", julia: "julia", jl: "julia" };
function langOf(info) {
  const word = info.trim().split(/[\s{]/, 1)[0].toLowerCase();
  return LANGS[word] ?? null;
}
var OPEN_FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
var CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;
function findCodeBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    if (!open) {
      const m2 = OPEN_FENCE.exec(lines[i]);
      if (m2 && !(m2[1][0] === "`" && m2[2].includes("`"))) {
        open = { char: m2[1][0], len: m2[1].length, lang: langOf(m2[2]), start: i };
      }
      continue;
    }
    const m = CLOSE_FENCE.exec(lines[i]);
    if (m && m[1][0] === open.char && m[1].length >= open.len) {
      if (open.lang) {
        blocks.push({
          lang: open.lang,
          code: lines.slice(open.start + 1, i).join("\n"),
          startLine: open.start,
          endLine: i
        });
      }
      open = null;
    }
  }
  if (open?.lang) {
    let end = lines.length - 1;
    if (end > open.start && lines[end] === "") end--;
    blocks.push({
      lang: open.lang,
      code: lines.slice(open.start + 1, end + 1).join("\n"),
      startLine: open.start,
      endLine: end
    });
  }
  return blocks;
}
var STATUS = /^<!-- notebook-status: (.*) -->$/;
function statusAfter(lines, endLine) {
  const m = STATUS.exec(lines[endLine + 1] ?? "");
  return m ? m[1] : null;
}
function statusKind(status) {
  if (status.startsWith("ok")) return "ok";
  if (status.startsWith("failed")) return "failed";
  if (status.startsWith("skipped")) return "skipped";
  return "running";
}
function untilLineForCursor(text, line) {
  let until = null;
  for (const block of findCodeBlocks(text)) {
    if (block.startLine > line) break;
    until = block.endLine;
  }
  return until;
}
var IMAGE_OPEN = "<!-- notebook-output -->";
var IMAGE_CLOSE = "<!-- /notebook-output -->";
var OUT_OPEN = "<!-- notebook-stdout -->";
var OUT_CLOSE = "<!-- /notebook-stdout -->";
var ERROR_OPEN = "<!-- notebook-error -->";
var ERROR_CLOSE = "<!-- /notebook-error -->";
var ANSWER = "![answer]";
var TEXT_FENCE = /^(`{3,})text$/;
function fencedText(lines, kinds, first, close, kind) {
  let body = [first, close];
  const fence = TEXT_FENCE.exec(lines[first] ?? "");
  if (fence && close - 1 > first && lines[close - 1] === fence[1]) {
    kinds.set(first, "fence");
    kinds.set(close - 1, "fence");
    body = [first + 1, close - 1];
  }
  for (let t = body[0]; t < body[1]; t++) kinds.set(t, kind);
  return body[1] > body[0] ? lines.slice(body[0], body[1]).join("\n") : null;
}
function errorSummary(error) {
  const lines = error.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length === 0) return "Error";
  return lines[0].startsWith("Traceback (most recent call last)") ? lines[lines.length - 1] : lines[0];
}
var IMAGE_LINK = /^!\[[^\]]*\]\((.+)\)$/;
function outputCells(lines, blocks) {
  const cells = [];
  for (const block of blocks) {
    const from = block.endLine + 1;
    const kinds = /* @__PURE__ */ new Map();
    const images = [];
    let text = null;
    let error = null;
    let status = null;
    let k = from;
    const m = STATUS.exec(lines[k] ?? "");
    if (m) {
      status = m[1];
      kinds.set(k++, "marker");
    }
    if (lines[k] === IMAGE_OPEN) {
      const close = lines.indexOf(IMAGE_CLOSE, k + 1);
      if (close !== -1) {
        kinds.set(k, "marker");
        for (let j = k + 1; j < close; j++) {
          kinds.set(j, "image");
          const link = IMAGE_LINK.exec(lines[j]);
          if (link) images.push(link[1]);
        }
        kinds.set(close, "marker");
        k = close + 1;
      }
    }
    if (lines[k] === OUT_OPEN) {
      const close = lines.indexOf(OUT_CLOSE, k + 1);
      if (close !== -1) {
        kinds.set(k, "marker");
        let j = k + 1;
        if (lines[j] === ANSWER) kinds.set(j++, "marker");
        text = fencedText(lines, kinds, j, close, "text");
        kinds.set(close, "marker");
        k = close + 1;
      }
    }
    if (lines[k] === ERROR_OPEN) {
      const close = lines.indexOf(ERROR_CLOSE, k + 1);
      if (close !== -1) {
        kinds.set(k, "marker");
        error = fencedText(lines, kinds, k + 1, close, "error");
        kinds.set(close, "marker");
        k = close + 1;
      }
    }
    if (k > from) cells.push({ endLine: block.endLine, status, from, to: k - 1, images, text, error, kinds });
  }
  return cells;
}
function codeSignature(text) {
  return findCodeBlocks(text).map((b) => `${b.lang}\0${b.code}`).join("");
}
var SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
var PLOT_NAME = /^(py|jl)-[0-9a-f]{12}-\d+\.png$/;
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function joinVault(...parts) {
  return parts.flatMap((p) => p.split("/")).filter((s) => s !== "" && s !== ".").join("/");
}
function linkTarget(vaultPath) {
  return vaultPath.split("/").map((s) => encodeURIComponent(s).replace(/\(/g, "%28").replace(/\)/g, "%29")).join("/");
}
function placeImages(content, images, folder) {
  const links = /* @__PURE__ */ new Map();
  const files = [];
  for (const image of images) {
    const vaultPath = joinVault(folder, image.name);
    links.set(`![](${image.path})`, `![](${linkTarget(vaultPath)})`);
    files.push({ vaultPath, data: base64ToBytes(image.data) });
  }
  const placed = content.split("\n").map((line) => links.get(line) ?? line).join("\n");
  return { content: placed, files };
}
var MAX_DIFF_CELLS = 4e6;
function diffText(oldText, newText) {
  if (oldText === newText) return [];
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const hunks = [];
  const n = am.length;
  const m = bm.length;
  if (n === 0 || m === 0 || n * m > MAX_DIFF_CELLS) {
    hunks.push([pre, pre + n, pre, pre + m]);
  } else {
    const lcs = new Uint32Array((n + 1) * (m + 1));
    for (let i2 = n - 1; i2 >= 0; i2--) {
      for (let j2 = m - 1; j2 >= 0; j2--) {
        lcs[i2 * (m + 1) + j2] = am[i2] === bm[j2] ? lcs[(i2 + 1) * (m + 1) + j2 + 1] + 1 : Math.max(lcs[(i2 + 1) * (m + 1) + j2], lcs[i2 * (m + 1) + j2 + 1]);
      }
    }
    let i = 0;
    let j = 0;
    let start = null;
    const close = () => {
      if (start) hunks.push([pre + start[0], pre + i, pre + start[1], pre + j]);
      start = null;
    };
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        close();
        i++;
        j++;
        continue;
      }
      start ?? (start = [i, j]);
      if (lcs[(i + 1) * (m + 1) + j] >= lcs[i * (m + 1) + j + 1]) i++;
      else j++;
    }
    if (i < n || j < m) {
      start ?? (start = [i, j]);
      i = n;
      j = m;
    }
    close();
  }
  const starts = [0];
  for (const line of a) starts.push(starts[starts.length - 1] + line.length + 1);
  const end = oldText.length + 1;
  return hunks.map(([aFrom, aTo, bFrom, bTo]) => {
    const from = starts[aFrom];
    const to = starts[aTo];
    const insert = b.slice(bFrom, bTo).map((line) => line + "\n").join("");
    if (to < end) return { from, to, insert };
    if (from === end) return { from: oldText.length, to: oldText.length, insert: "\n" + insert.slice(0, -1) };
    if (insert !== "") return { from, to: oldText.length, insert: insert.slice(0, -1) };
    return { from: Math.max(0, from - 1), to: oldText.length, insert: "" };
  });
}
function isObject(x) {
  return typeof x === "object" && x !== null;
}
function parseRunResponse(json) {
  if (!isObject(json) || json.ok !== true) return null;
  const { content, folder, images, messages } = json;
  if (typeof content !== "string" || typeof folder !== "string" || !SAFE_NAME.test(folder)) return null;
  if (!Array.isArray(images) || !Array.isArray(messages)) return null;
  const okImages = images.every(
    (i) => isObject(i) && typeof i.path === "string" && typeof i.name === "string" && SAFE_NAME.test(i.name) && typeof i.data === "string"
  );
  const okMessages = messages.every((m) => isObject(m) && typeof m.level === "string" && typeof m.text === "string");
  if (!okImages || !okMessages) return null;
  return json;
}
function formatMessage(text) {
  const lines = text.trimEnd().split("\n");
  const kept = lines.length <= 10 ? lines : [lines[0], "\u2026", ...lines.slice(-8)];
  const out = kept.join("\n");
  return out.length <= 1200 ? out : "\u2026" + out.slice(-1199);
}
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}
async function runNote(deps, notePath2, untilLine) {
  const { settings } = deps;
  if (!settings.secret) {
    deps.notify("notebook: set the server secret in the plugin settings", ERROR_MS);
    return "failed";
  }
  await deps.note.save();
  const snapshot = await deps.note.read();
  deps.started?.(snapshot);
  const headers = {
    "X-Notebook-Secret": settings.secret,
    // Header values must be ASCII; the server decodes this
    "X-Notebook-Path": encodeURIComponent(notePath2)
  };
  if (untilLine !== void 0) headers["X-Notebook-Line"] = String(untilLine);
  let res;
  try {
    res = await deps.http(`${settings.serverUrl.replace(/\/+$/, "")}/run`, headers);
  } catch (err) {
    deps.notify(
      `notebook: server not reachable at ${settings.serverUrl}. Is it running in Termux?
${errorText(err)}`,
      ERROR_MS
    );
    return "failed";
  }
  if (res.status !== 200) {
    const error = isObject(res.json) && typeof res.json.error === "string" ? res.json.error : `HTTP ${res.status}`;
    deps.notify(`notebook: ${error}`, ERROR_MS);
    return "failed";
  }
  const body = parseRunResponse(res.json);
  if (!body) {
    deps.notify("notebook: unexpected response from the server", ERROR_MS);
    return "failed";
  }
  for (const m of body.messages) {
    if (m.level === "error") deps.notify(formatMessage(m.text), ERROR_MS);
    else if (m.level === "warn") deps.notify(formatMessage(m.text), WARN_MS);
  }
  const folder = joinVault(settings.assetsFolder, body.folder);
  const placed = placeImages(body.content, body.images, folder);
  for (const file of placed.files) await deps.vault.writeBinary(file.vaultPath, file.data);
  let result = "unchanged";
  if (placed.content !== snapshot) {
    if (!await deps.note.apply(snapshot, placed.content)) {
      deps.notify("notebook: the note changed while it ran, so the output was not inserted. Run it again.", WARN_MS);
      return "stale";
    }
    result = "applied";
  }
  const keep = new Set(placed.files.map((f) => f.vaultPath));
  for (const path of await deps.vault.list(folder)) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!keep.has(path) && PLOT_NAME.test(name)) await deps.vault.remove(path);
  }
  return result;
}
var FLASH_MS = 1e3;
function covers(until, endLine) {
  return until === void 0 || endLine <= until;
}
function widen(a, b) {
  return a === void 0 || b === void 0 ? void 0 : Math.max(a, b);
}
var RunQueue = class {
  constructor(runOne, changed) {
    /** target: what is running now; queued/until: what runs next */
    this.active = /* @__PURE__ */ new Map();
    this.runOne = runOne;
    this.changed = changed;
  }
  isRunning(path) {
    return this.active.has(path);
  }
  /** The blocks the current run of a note covers, or null when it is not running */
  current(path) {
    const state = this.active.get(path);
    return state ? { until: state.target } : null;
  }
  /** Resolves when this request has run, or right away if it was queued */
  async run(path, until) {
    const current = this.active.get(path);
    if (current) {
      current.until = current.queued ? widen(current.until, until) : until;
      current.queued = true;
      return;
    }
    const state = { target: until, queued: false, until: void 0 };
    this.active.set(path, state);
    this.changed();
    try {
      for (; ; ) {
        try {
          await this.runOne(path, state.target);
        } catch (err) {
          console.error("notebook:", err);
        }
        if (!state.queued) break;
        state.queued = false;
        state.target = state.until;
        this.changed();
      }
    } finally {
      this.active.delete(path);
      this.changed();
    }
  }
};
var Reveals = class {
  constructor() {
    this.pending = /* @__PURE__ */ new Map();
  }
  add(path, key, endLine) {
    const list = this.pending.get(path) ?? [];
    if (!list.some((r) => r.key === key)) list.push({ key, endLine });
    this.pending.set(path, list);
  }
  /** Keys of the blocks a finished run of `path` up to `until` covered; forgets them */
  take(path, until) {
    const list = this.pending.get(path);
    if (!list) return [];
    const done = list.filter((r) => covers(until, r.endLine));
    const rest = list.filter((r) => !covers(until, r.endLine));
    if (rest.length > 0) this.pending.set(path, rest);
    else this.pending.delete(path);
    return done.map((r) => r.key);
  }
};
var AutoRun = class {
  constructor() {
    this.seen = /* @__PURE__ */ new Map();
  }
  remember(path, text) {
    this.seen.set(path, codeSignature(text));
  }
  /** True when the code changed since it was last seen; records the new code */
  shouldRun(path, text) {
    const signature = codeSignature(text);
    const previous = this.seen.get(path);
    this.seen.set(path, signature);
    return previous !== void 0 && previous !== signature && signature !== "";
  }
  rename(from, to) {
    const signature = this.seen.get(from);
    this.seen.delete(from);
    if (signature !== void 0) this.seen.set(to, signature);
  }
};

// src/editor.ts
var import_state = require("@codemirror/state");
var import_view = require("@codemirror/view");
var import_obsidian2 = require("obsidian");

// src/ui.ts
var import_obsidian = require("obsidian");
var SVG = "http://www.w3.org/2000/svg";
var LANG_LABEL = { python: "Python", julia: "Julia" };
function runLabel(lang) {
  return `Run every ${LANG_LABEL[lang]} block up to and including this one`;
}
function spinner() {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "notebook-spinner");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  const ring = document.createElementNS(SVG, "circle");
  for (const [k, v] of Object.entries({ cx: "12", cy: "12", r: "10", stroke: "currentColor", "stroke-width": "4", opacity: "0.25" })) {
    ring.setAttribute(k, v);
  }
  const arc = document.createElementNS(SVG, "path");
  arc.setAttribute("fill", "currentColor");
  arc.setAttribute("opacity", "0.75");
  arc.setAttribute("d", "M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z");
  svg.append(ring, arc);
  return svg;
}
function flashFor(status) {
  const kind = status ? statusKind(status) : null;
  return kind === "ok" || kind === "failed" ? kind : null;
}
function renderOutput(view, onImageLoad) {
  const box = createDiv({ cls: "notebook-output" });
  if (view.error !== null) box.addClass("is-error");
  box.createSpan({ cls: "notebook-output-flair", text: view.error !== null ? "Error" : "Output" });
  if (view.images.length > 0) {
    const plots = box.createDiv({ cls: "notebook-output-plots" });
    for (const src of view.images) {
      if (src === null) {
        plots.createDiv({ cls: "notebook-output-missing", text: "Plot not in the vault yet. Run the note to copy it in." });
        continue;
      }
      const img = plots.createEl("img", { attr: { src, alt: "Plot" } });
      if (onImageLoad) img.addEventListener("load", onImageLoad, { once: true });
    }
  }
  if (view.text !== null) {
    box.createEl("pre", { cls: "notebook-output-text" }).createEl("code", { text: view.text });
  }
  if (view.error !== null) {
    const details = box.createEl("details", { cls: "notebook-output-error" });
    details.createEl("summary", { text: errorSummary(view.error) });
    details.createEl("pre", { cls: "notebook-output-trace" }).createEl("code", { text: view.error });
  }
  return box;
}
function setToggle(toggle, hidden) {
  toggle.empty();
  (0, import_obsidian.setIcon)(toggle.createSpan({ cls: "notebook-run-icon" }), hidden ? "chevron-right" : "chevron-down");
  toggle.createSpan({ text: "Output" });
  toggle.setAttribute("aria-expanded", String(!hidden));
  toggle.setAttribute("aria-label", hidden ? "Show output" : "Hide output");
}
function renderBar(state, box, onRun, onToggle) {
  const bar = createDiv({ cls: "notebook-run-bar" });
  const isHidden = () => box !== null && box.hidden === true;
  bar.dataset.output = box === null ? "none" : isHidden() ? "hidden" : "shown";
  if (state.running) bar.dataset.running = "true";
  const toggle = bar.createEl("button", { cls: "notebook-output-toggle", attr: { type: "button" } });
  if (box === null) {
    toggle.disabled = true;
    toggle.tabIndex = -1;
    toggle.setAttribute("aria-hidden", "true");
  }
  setToggle(toggle, isHidden());
  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    if (!box) return;
    box.hidden = !isHidden();
    bar.dataset.output = isHidden() ? "hidden" : "shown";
    setToggle(toggle, isHidden());
    onToggle(isHidden());
  });
  const group = bar.createDiv({ cls: "notebook-run-group" });
  if (state.status) {
    group.createSpan({
      cls: "notebook-run-status",
      text: state.status,
      attr: { "data-state": statusKind(state.status), title: state.status }
    });
  }
  const button = group.createEl("button", {
    cls: "notebook-run-button",
    attr: { type: "button", "aria-label": state.label }
  });
  if (state.running) {
    button.disabled = true;
    button.addClass("is-running");
    button.appendChild(spinner());
    button.createSpan({ text: "Running\u2026" });
  } else {
    (0, import_obsidian.setIcon)(button.createSpan({ cls: "notebook-run-icon" }), "play");
    button.createSpan({ text: "Run to here" });
    if (state.flash) button.addClass(`is-flash-${state.flash}`);
  }
  button.addEventListener("click", (event) => {
    event.preventDefault();
    onRun();
  });
  return bar;
}
function renderCell(state, onImageLoad) {
  const cell = createDiv({ cls: "notebook-cell" });
  let box = null;
  if (state.output) {
    box = renderOutput(state.output, onImageLoad);
    box.hidden = state.hidden;
  }
  if (state.bar) cell.appendChild(renderBar(state.bar, box, state.onRun, state.onToggle));
  if (box) cell.appendChild(box);
  return cell;
}

// src/editor.ts
var refreshEffect = import_state.StateEffect.define();
var markerLine = import_view.Decoration.line({ class: "notebook-marker" });
function notePath(state) {
  return state.field(import_obsidian2.editorInfoField, false)?.file?.path ?? null;
}
function isLive(state) {
  return state.field(import_obsidian2.editorLivePreviewField, false) === true;
}
function hiddenKey(path, block) {
  return `${path}\0${block.lang}\0${block.code}`;
}
var CellWidget = class extends import_view.WidgetType {
  constructor(host, endLine, key, bar, output) {
    super();
    this.host = host;
    this.endLine = endLine;
    this.key = key;
    this.bar = bar;
    this.output = output;
    this.hidden = key !== null && host.isHidden(key);
    this.signature = JSON.stringify({ endLine, key, bar, output, hidden: this.hidden });
  }
  eq(other) {
    return other.signature === this.signature;
  }
  toDOM(view) {
    return renderCell(
      {
        bar: this.bar,
        output: this.output,
        hidden: this.hidden,
        onRun: () => {
          const path = notePath(view.state);
          if (path) void this.host.runTo(path, this.endLine, this.key ?? void 0);
        },
        onToggle: (hidden) => {
          if (this.key !== null) this.host.setHidden(this.key, hidden);
          view.requestMeasure();
        }
      },
      // A plot changes the height once it loads, after the editor measured the cell
      () => view.requestMeasure()
    );
  }
};
function outputView(cell, path, host) {
  if (cell.images.length === 0 && cell.text === null && cell.error === null) return null;
  return {
    images: cell.images.map((target) => path === null ? null : host.resolveImage(target, path)),
    text: cell.text,
    error: cell.error
  };
}
function build(state, host) {
  const doc = state.doc;
  const path = notePath(state);
  const live = isLive(state);
  const text = doc.toString();
  const lines = text.split("\n");
  const blocks = findCodeBlocks(text);
  const cells = new Map(outputCells(lines, blocks).map((c) => [c.endLine, c]));
  const run = path === null ? null : host.running(path);
  const done = path === null ? null : host.justFinished(path);
  const ranges = [];
  for (const block of blocks) {
    if (block.endLine >= doc.lines) continue;
    const cell = cells.get(block.endLine);
    const status = cell?.status ?? null;
    const key = path === null ? null : hiddenKey(path, block);
    let bar = null;
    if (host.buttonsEnabled()) {
      const running = run !== null && covers(run.until, block.endLine);
      const flash = !running && done !== null && covers(done.until, block.endLine) ? flashFor(status) : null;
      bar = { status, running, flash, label: runLabel(block.lang) };
    }
    if (cell) {
      const from = doc.line(cell.from + 1).from;
      const to = doc.line(cell.to + 1).to;
      const touched = state.selection.ranges.some((r) => r.from <= to && r.to >= from);
      if (live && !touched) {
        const output = outputView(cell, path, host);
        const decoration = bar || output ? import_view.Decoration.replace({ block: true, widget: new CellWidget(host, block.endLine, key, bar, output) }) : import_view.Decoration.replace({ block: true });
        ranges.push(decoration.range(from, to));
        continue;
      }
      for (const [line, kind] of cell.kinds) {
        if (kind === "marker" || kind === "fence") ranges.push(markerLine.range(doc.line(line + 1).from));
      }
    }
    if (bar) {
      const widget = new CellWidget(host, block.endLine, key, bar, null);
      ranges.push(import_view.Decoration.widget({ widget, block: true, side: 1 }).range(doc.line(block.endLine + 1).to));
    }
  }
  return import_view.Decoration.set(ranges, true);
}
function notebookExtension(host) {
  const field = import_state.StateField.define({
    create: (state) => build(state, host),
    update(value, tr) {
      const rebuild = tr.docChanged || tr.effects.some((e) => e.is(refreshEffect)) || isLive(tr.startState) !== isLive(tr.state) || // the cell opens up as text while the selection is in it
      tr.selection !== void 0 && isLive(tr.state);
      return rebuild ? build(tr.state, host) : value;
    },
    provide: (f) => import_view.EditorView.decorations.from(f)
  });
  const tracker = import_view.ViewPlugin.define((view) => {
    host.views.add(view);
    return { destroy: () => host.views.delete(view) };
  });
  return [field, tracker];
}

// src/main.ts
function isNote(file) {
  return file instanceof import_obsidian3.TFile && file.extension === "md";
}
function toArrayBuffer(data) {
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
}
var NotebookPlugin = class extends import_obsidian3.Plugin {
  constructor() {
    super(...arguments);
    this.settings = { ...DEFAULT_SETTINGS };
    this.views = /* @__PURE__ */ new Set();
    this.queue = new RunQueue(
      (path, until) => this.runOnce(path, until),
      () => this.refreshViews()
    );
    this.auto = new AutoRun();
    this.timers = /* @__PURE__ */ new Map();
    /** When each note's last run ended, and what it covered */
    this.finished = /* @__PURE__ */ new Map();
    /** Blocks whose output the user hid (see hiddenKey); kept for the session */
    this.hidden = /* @__PURE__ */ new Set();
    /** Blocks to show the output of when their run is done */
    this.reveals = new Reveals();
  }
  async onload() {
    await this.loadSettings();
    this.registerEditorExtension(notebookExtension(this));
    this.registerMarkdownPostProcessor((el, ctx) => this.decorateReading(el, ctx));
    this.addSettingTab(new NotebookSettingTab(this.app, this));
    this.addCommand({
      id: "run-all",
      name: "Run all code blocks",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!isNote(file)) return false;
        if (!checking) void this.queue.run(file.path);
        return true;
      }
    });
    this.addCommand({
      id: "run-to-cursor",
      name: "Run up to the block at the cursor",
      editorCheckCallback: (checking, editor, ctx) => {
        if (!isNote(ctx.file)) return false;
        if (checking) return true;
        const until = untilLineForCursor(editor.getValue(), editor.getCursor().line);
        if (until === null) new import_obsidian3.Notice("notebook: no code block at or above the cursor");
        else void this.queue.run(ctx.file.path, until);
        return true;
      }
    });
    this.addCommand({
      id: "toggle-auto-run",
      name: "Toggle auto-run on save",
      callback: async () => {
        this.settings.autoRun = !this.settings.autoRun;
        await this.saveSettings();
        new import_obsidian3.Notice(`notebook: auto-run ${this.settings.autoRun ? "on" : "off"}`);
      }
    });
    this.registerEvent(this.app.workspace.on("file-open", (file) => void this.remember(file)));
    this.registerEvent(this.app.vault.on("modify", (file) => this.onModify(file)));
    this.registerEvent(this.app.vault.on("rename", (file, old) => this.auto.rename(old, file.path)));
    this.app.workspace.onLayoutReady(() => {
      for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
        if (leaf.view instanceof import_obsidian3.MarkdownView) void this.remember(leaf.view.file);
      }
    });
  }
  onunload() {
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
  }
  async loadSettings() {
    this.settings = { ...DEFAULT_SETTINGS, ...await this.loadData() };
  }
  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshViews();
  }
  // Host (the editor bars)
  buttonsEnabled() {
    return this.settings.showButtons;
  }
  running(path) {
    return this.queue.current(path);
  }
  justFinished(path) {
    const last = this.finished.get(path);
    return last && Date.now() - last.at < FLASH_MS ? { until: last.until } : null;
  }
  runTo(path, endLine, key) {
    if (key !== void 0 && this.settings.revealOnRun) this.reveals.add(path, key, endLine);
    return this.queue.run(path, endLine);
  }
  isHidden(key) {
    return this.hidden.has(key);
  }
  setHidden(key, hidden) {
    if (hidden) this.hidden.add(key);
    else this.hidden.delete(key);
  }
  resolveImage(target, sourcePath) {
    let path = target;
    try {
      path = decodeURIComponent(target);
    } catch {
    }
    if (path.startsWith("/")) return null;
    const file = this.app.metadataCache.getFirstLinkpathDest(path, sourcePath) ?? this.app.vault.getAbstractFileByPath((0, import_obsidian3.normalizePath)(path));
    return file instanceof import_obsidian3.TFile ? this.app.vault.getResourcePath(file) : null;
  }
  refreshViews() {
    for (const view of this.views) view.dispatch({ effects: refreshEffect.of(null) });
  }
  // Auto-run
  async remember(file) {
    if (!isNote(file)) return;
    try {
      this.auto.remember(file.path, await this.app.vault.cachedRead(file));
    } catch (err) {
      console.error("notebook: could not read", file.path, err);
    }
  }
  onModify(file) {
    if (!this.settings.autoRun || !isNote(file) || !this.viewFor(file)) return;
    window.clearTimeout(this.timers.get(file.path));
    const delay = Math.max(MIN_AUTO_RUN_DELAY_MS, this.settings.autoRunDelayMs);
    const timer = window.setTimeout(async () => {
      this.timers.delete(file.path);
      try {
        if (this.auto.shouldRun(file.path, await this.app.vault.read(file))) void this.queue.run(file.path);
      } catch (err) {
        console.error("notebook: auto-run skipped", file.path, err);
      }
    }, delay);
    this.timers.set(file.path, timer);
  }
  // Reading view: the same cell as live preview, under each code block
  decorateReading(el, ctx) {
    const info = ctx.getSectionInfo(el);
    if (!info) return;
    const lines = info.text.split("\n");
    const blocks = findCodeBlocks(info.text);
    const cells = outputCells(lines, blocks);
    if (cells.some((c) => c.from <= info.lineStart && info.lineStart <= c.to)) {
      el.addClass("notebook-hidden");
      return;
    }
    const pres = Array.from(el.querySelectorAll("pre"));
    const inSection = blocks.filter((b) => b.startLine >= info.lineStart && b.endLine <= info.lineEnd);
    inSection.forEach((block, k) => {
      const pre = pres[k];
      if (!pre) return;
      const cell = cells.find((c) => c.endLine === block.endLine);
      const output = cell && (cell.images.length > 0 || cell.text !== null || cell.error !== null) ? {
        images: cell.images.map((target) => this.resolveImage(target, ctx.sourcePath)),
        text: cell.text,
        error: cell.error
      } : null;
      const key = hiddenKey(ctx.sourcePath, block);
      const label = runLabel(block.lang);
      const last = this.justFinished(ctx.sourcePath);
      const status = cell?.status ?? null;
      const draw = (bar) => renderCell({
        bar,
        output,
        hidden: this.isHidden(key),
        onToggle: (hidden) => this.setHidden(key, hidden),
        onRun: async () => {
          replace(draw({ status, running: true, flash: null, label }));
          let now = status;
          try {
            await this.runTo(ctx.sourcePath, block.endLine, key);
            const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
            if (isNote(file)) now = statusAfter((await this.app.vault.cachedRead(file)).split("\n"), block.endLine);
          } catch (err) {
            console.error("notebook:", err);
          }
          replace(draw({ status: now, running: false, flash: flashFor(now), label }));
        }
      });
      const flash = last && covers(last.until, block.endLine) ? flashFor(status) : null;
      let current = draw(this.settings.showButtons ? { status, running: false, flash, label } : null);
      const replace = (next) => {
        current.replaceWith(next);
        current = next;
      };
      pre.insertAdjacentElement("afterend", current);
    });
  }
  // Running
  async runOnce(path, until) {
    const file = this.app.vault.getAbstractFileByPath(path);
    try {
      if (isNote(file)) await runNote(this.deps(file), path, until);
    } finally {
      this.finished.set(path, { at: Date.now(), until });
      for (const key of this.reveals.take(path, until)) this.hidden.delete(key);
    }
  }
  deps(file) {
    return {
      settings: this.settings,
      http: async (url, headers) => {
        const res = await (0, import_obsidian3.requestUrl)({ url, method: "GET", headers, throw: false });
        let json = null;
        try {
          json = res.json;
        } catch {
        }
        return { status: res.status, json };
      },
      note: this.noteIO(file),
      vault: this.vaultIO(),
      notify: (message, timeout) => new import_obsidian3.Notice(message, timeout),
      // Saving for the run fires a modify; it must not queue an auto-run behind it
      started: (snapshot) => this.auto.remember(file.path, snapshot)
    };
  }
  viewFor(file) {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (leaf.view instanceof import_obsidian3.MarkdownView && leaf.view.file?.path === file.path) return leaf.view;
    }
    return null;
  }
  noteIO(file) {
    return {
      save: async () => {
        await this.viewFor(file)?.save();
      },
      read: async () => {
        const view = this.viewFor(file);
        return view ? view.getViewData() : this.app.vault.read(file);
      },
      apply: async (expected, next) => {
        const view = this.viewFor(file);
        if (view && view.getMode() === "source") {
          const editor = view.editor;
          if (editor.getValue() !== expected) return false;
          editor.transaction({
            changes: diffText(expected, next).map((c) => ({
              from: editor.offsetToPos(c.from),
              to: editor.offsetToPos(c.to),
              text: c.insert
            }))
          });
          view.requestSave();
          return true;
        }
        let stale = false;
        await this.app.vault.process(file, (data) => {
          if (data === expected) return next;
          stale = true;
          return data;
        });
        return !stale;
      }
    };
  }
  vaultIO() {
    const vault = this.app.vault;
    return {
      writeBinary: async (path, data) => {
        path = (0, import_obsidian3.normalizePath)(path);
        await this.ensureFolder(path.slice(0, path.lastIndexOf("/")));
        const existing = vault.getAbstractFileByPath(path);
        if (existing instanceof import_obsidian3.TFile) {
          const old = new Uint8Array(await vault.readBinary(existing));
          if (!sameBytes(old, data)) await vault.modifyBinary(existing, toArrayBuffer(data));
        } else {
          await vault.createBinary(path, toArrayBuffer(data));
        }
      },
      list: async (folder) => {
        const found = vault.getAbstractFileByPath((0, import_obsidian3.normalizePath)(folder));
        if (!(found instanceof import_obsidian3.TFolder)) return [];
        return found.children.filter((c) => c instanceof import_obsidian3.TFile).map((c) => c.path);
      },
      remove: async (path) => {
        const found = vault.getAbstractFileByPath(path);
        if (found instanceof import_obsidian3.TFile) await vault.delete(found);
      }
    };
  }
  async ensureFolder(folder) {
    let current = "";
    for (const part of folder.split("/").filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (this.app.vault.getAbstractFileByPath(current)) continue;
      try {
        await this.app.vault.createFolder(current);
      } catch (err) {
        if (!this.app.vault.getAbstractFileByPath(current)) throw err;
      }
    }
  }
};
var NotebookSettingTab = class extends import_obsidian3.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    const settings = this.plugin.settings;
    const save = () => this.plugin.saveSettings();
    containerEl.empty();
    new import_obsidian3.Setting(containerEl).setName("Server URL").setDesc("Where the notebook server in Termux listens.").addText(
      (text) => text.setPlaceholder(DEFAULT_SETTINGS.serverUrl).setValue(settings.serverUrl).onChange(async (value) => {
        settings.serverUrl = value.trim() || DEFAULT_SETTINGS.serverUrl;
        await save();
      })
    );
    new import_obsidian3.Setting(containerEl).setName("Secret").setDesc("The NOTEBOOK_SECRET the server was started with.").addText((text) => {
      text.inputEl.type = "password";
      text.setValue(settings.secret).onChange(async (value) => {
        settings.secret = value.trim();
        await save();
      });
    });
    new import_obsidian3.Setting(containerEl).setName("Connection").setDesc("Check that the server is up and accepts the secret.").addButton(
      (button) => button.setButtonText("Test").onClick(async () => {
        try {
          const res = await (0, import_obsidian3.requestUrl)({
            url: `${settings.serverUrl.replace(/\/+$/, "")}/health`,
            headers: { "X-Notebook-Secret": settings.secret },
            throw: false
          });
          const ok = res.status === 200 && res.json?.secret_ok === true;
          new import_obsidian3.Notice(ok ? "notebook: server reachable, secret accepted" : `notebook: server answered, but the secret was refused (HTTP ${res.status})`);
        } catch (err) {
          new import_obsidian3.Notice(`notebook: server not reachable at ${settings.serverUrl}
${String(err)}`, ERROR_MS);
        }
      })
    );
    new import_obsidian3.Setting(containerEl).setName("Plot folder").setDesc("Vault folder plots are copied into, one subfolder per note.").addText(
      (text) => text.setPlaceholder(DEFAULT_SETTINGS.assetsFolder).setValue(settings.assetsFolder).onChange(async (value) => {
        settings.assetsFolder = (0, import_obsidian3.normalizePath)(value.trim() || DEFAULT_SETTINGS.assetsFolder);
        await save();
      })
    );
    new import_obsidian3.Setting(containerEl).setName("Auto-run").setDesc("Run a note's code blocks when a save changes its code.").addToggle(
      (toggle) => toggle.setValue(settings.autoRun).onChange(async (value) => {
        settings.autoRun = value;
        await save();
      })
    );
    new import_obsidian3.Setting(containerEl).setName("Auto-run delay").setDesc(`Milliseconds to wait after a save before running (at least ${MIN_AUTO_RUN_DELAY_MS}).`).addText((text) => {
      text.inputEl.type = "number";
      text.setValue(String(settings.autoRunDelayMs)).onChange(async (value) => {
        const ms = Number(value);
        if (Number.isFinite(ms) && ms >= 0) {
          settings.autoRunDelayMs = ms;
          await save();
        }
      });
    });
    new import_obsidian3.Setting(containerEl).setName("Show output after a run").setDesc("When a block's Run to here is done, show that block's output if it was hidden.").addToggle(
      (toggle) => toggle.setValue(settings.revealOnRun).onChange(async (value) => {
        settings.revealOnRun = value;
        await save();
      })
    );
    new import_obsidian3.Setting(containerEl).setName("Run buttons").setDesc("Show a Run to here button under each python and julia block.").addToggle(
      (toggle) => toggle.setValue(settings.showButtons).onChange(async (value) => {
        settings.showButtons = value;
        await save();
      })
    );
  }
};
