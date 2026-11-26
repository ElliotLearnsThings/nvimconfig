// Logic of the notebook plugin that needs nothing from Obsidian, so node can test
// it: finding code blocks, talking to the server, placing plots and applying the
// new note text. main.ts wires it to the app.

export type Lang = "python" | "julia";

export interface Settings {
  serverUrl: string;
  secret: string;
  /** Vault folder the plots are stored in, one subfolder per note */
  assetsFolder: string;
  autoRun: boolean;
  autoRunDelayMs: number;
  showButtons: boolean;
  /** A block's Run to here shows its output again when the run is done */
  revealOnRun: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  serverUrl: "http://127.0.0.1:7321",
  secret: "",
  assetsFolder: "_notebook",
  autoRun: true,
  autoRunDelayMs: 500,
  showButtons: true,
  revealOnRun: true,
};

/** Never auto-run sooner than this after a save (see AutoRun) */
export const MIN_AUTO_RUN_DELAY_MS = 200;

export const ERROR_MS = 10000;
export const WARN_MS = 6000;

// ---------------------------------------------------------------------------
// Code blocks
// ---------------------------------------------------------------------------

export interface CodeBlock {
  lang: Lang;
  code: string;
  /** 0-based line of the opening fence */
  startLine: number;
  /** 0-based line of the closing fence (the last line, for a block left open) */
  endLine: number;
}

const LANGS: Record<string, Lang> = { python: "python", py: "python", julia: "julia", jl: "julia" };

/** The notebook language of a fence info string, as the Neovim notebook reads it */
export function langOf(info: string): Lang | null {
  const word = info.trim().split(/[\s{]/, 1)[0].toLowerCase();
  return LANGS[word] ?? null;
}

const OPEN_FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;

/** The python and julia fenced blocks of a note, in order */
export function findCodeBlocks(text: string): CodeBlock[] {
  const lines = text.split("\n");
  const blocks: CodeBlock[] = [];
  let open: { char: string; len: number; lang: Lang | null; start: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (!open) {
      const m = OPEN_FENCE.exec(lines[i]);
      // A backtick fence's info string cannot contain a backtick (CommonMark)
      if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
        open = { char: m[1][0], len: m[1].length, lang: langOf(m[2]), start: i };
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
          endLine: i,
        });
      }
      open = null;
    }
  }
  if (open?.lang) {
    // An unclosed fence runs to the end of the note, as in tree-sitter
    let end = lines.length - 1;
    if (end > open.start && lines[end] === "") end--;
    blocks.push({
      lang: open.lang,
      code: lines.slice(open.start + 1, end + 1).join("\n"),
      startLine: open.start,
      endLine: end,
    });
  }
  return blocks;
}

const STATUS = /^<!-- notebook-status: (.*) -->$/;

/** Text of the status comment the notebook writes under the block ending at endLine */
export function statusAfter(lines: string[], endLine: number): string | null {
  const m = STATUS.exec(lines[endLine + 1] ?? "");
  return m ? m[1] : null;
}

export type StatusKind = "ok" | "failed" | "skipped" | "running";

export function statusKind(status: string): StatusKind {
  if (status.startsWith("ok")) return "ok";
  if (status.startsWith("failed")) return "failed";
  if (status.startsWith("skipped")) return "skipped";
  return "running";
}

/**
 * Closing-fence line to run up to for a cursor on `line`: the block the cursor is
 * in, else the nearest block above it. null when there is none.
 */
export function untilLineForCursor(text: string, line: number): number | null {
  let until: number | null = null;
  for (const block of findCodeBlocks(text)) {
    if (block.startLine > line) break;
    until = block.endLine;
  }
  return until;
}

// What the notebook writes under a block (see lua/config/notebook/init.lua):
//   <!-- notebook-status: ... -->
//   <!-- notebook-output -->   ![](plot.png) ...   <!-- /notebook-output -->
//   <!-- notebook-stdout -->   ![answer]   ```text ... ```   <!-- /notebook-stdout -->
// and, from the notebook server, under a block that failed:
//   <!-- notebook-error -->    ```text ... ```   <!-- /notebook-error -->
export const IMAGE_OPEN = "<!-- notebook-output -->";
export const IMAGE_CLOSE = "<!-- /notebook-output -->";
export const OUT_OPEN = "<!-- notebook-stdout -->";
export const OUT_CLOSE = "<!-- /notebook-stdout -->";
export const ERROR_OPEN = "<!-- notebook-error -->";
export const ERROR_CLOSE = "<!-- /notebook-error -->";
const ANSWER = "![answer]";
const TEXT_FENCE = /^(`{3,})text$/;

/**
 * marker: the notebook's comments and ![answer]; fence: the fences around printed
 * output and errors; image: plot links; text: printed output; error: an error
 */
export type OutputKind = "marker" | "fence" | "image" | "text" | "error";

/** Everything the notebook wrote under one block */
export interface OutputCell {
  /** Closing fence line of the block */
  endLine: number;
  status: string | null;
  /** First and last line written under the block, status included */
  from: number;
  to: number;
  /** Plot link targets, as written */
  images: string[];
  /** Printed output, null when the block printed nothing */
  text: string | null;
  /** The error and its stack, when the block failed */
  error: string | null;
  /** Kind of every line in [from, to] */
  kinds: Map<number, OutputKind>;
}

/**
 * Mark the fenced text between open and close (exclusive) as `kind`, the fences
 * themselves as fence, and return the text (null when empty)
 */
function fencedText(lines: string[], kinds: Map<number, OutputKind>, first: number, close: number, kind: OutputKind): string | null {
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

/** The line to show for a collapsed error: the exception, not the stack */
export function errorSummary(error: string): string {
  const lines = error.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length === 0) return "Error";
  // Python ends with the exception; julia starts with it
  return lines[0].startsWith("Traceback (most recent call last)") ? lines[lines.length - 1] : lines[0];
}

const IMAGE_LINK = /^!\[[^\]]*\]\((.+)\)$/;

/** What the notebook wrote under each block that has anything under it, in order */
export function outputCells(lines: string[], blocks: CodeBlock[]): OutputCell[] {
  const cells: OutputCell[] = [];
  for (const block of blocks) {
    const from = block.endLine + 1;
    const kinds = new Map<number, OutputKind>();
    const images: string[] = [];
    let text: string | null = null;
    let error: string | null = null;
    let status: string | null = null;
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

/** Identifies the runnable code of a note; prose and outputs do not change it */
export function codeSignature(text: string): string {
  return findCodeBlocks(text)
    .map((b) => `${b.lang}\u0000${b.code}`)
    .join("\u0001");
}

// ---------------------------------------------------------------------------
// Plots
// ---------------------------------------------------------------------------

export interface ServerImage {
  /** Path as the note text links it (on the device running the server) */
  path: string;
  /** File name to store it under in the note's plot folder */
  name: string;
  /** base64 PNG */
  data: string;
}

export interface ImageFile {
  vaultPath: string;
  data: Uint8Array;
}

/** A file or folder name the server may hand us: no separators, no dot files */
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
/** Names the server gives plots; pruning never touches anything else */
const PLOT_NAME = /^(py|jl)-[0-9a-f]{12}-\d+\.png$/;

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Vault path joined from parts, without empty segments or stray slashes */
export function joinVault(...parts: string[]): string {
  return parts
    .flatMap((p) => p.split("/"))
    .filter((s) => s !== "" && s !== ".")
    .join("/");
}

/** A vault path as a markdown link target: spaces and parentheses would end it */
export function linkTarget(vaultPath: string): string {
  return vaultPath
    .split("/")
    .map((s) => encodeURIComponent(s).replace(/\(/g, "%28").replace(/\)/g, "%29"))
    .join("/");
}

/**
 * Point the plot links of `content` at copies in `folder`, which Obsidian can
 * show (it cannot read the server's data directory), and list the files to write.
 */
export function placeImages(
  content: string,
  images: ServerImage[],
  folder: string,
): { content: string; files: ImageFile[] } {
  const links = new Map<string, string>();
  const files: ImageFile[] = [];
  for (const image of images) {
    const vaultPath = joinVault(folder, image.name);
    links.set(`![](${image.path})`, `![](${linkTarget(vaultPath)})`);
    files.push({ vaultPath, data: base64ToBytes(image.data) });
  }
  const placed = content
    .split("\n")
    .map((line) => links.get(line) ?? line)
    .join("\n");
  return { content: placed, files };
}

// ---------------------------------------------------------------------------
// Applying the new text
// ---------------------------------------------------------------------------

/** Replace old[from, to) with insert; offsets refer to the old text */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/** Past this many line pairs, diffText replaces the changed middle in one piece */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * Line-level changes that turn oldText into newText, sorted and non-overlapping,
 * so the editor can apply them without moving the cursor or scroll position
 * outside the lines the run actually touched.
 */
export function diffText(oldText: string, newText: string): TextChange[] {
  if (oldText === newText) return [];
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);

  // Hunks as [aFrom, aTo) of a replaced by [bFrom, bTo) of b
  const hunks: [number, number, number, number][] = [];
  const n = am.length;
  const m = bm.length;
  if (n === 0 || m === 0 || n * m > MAX_DIFF_CELLS) {
    hunks.push([pre, pre + n, pre, pre + m]);
  } else {
    // lcs[i * (m + 1) + j]: longest common subsequence of am[i:] and bm[j:]
    const lcs = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * (m + 1) + j] =
          am[i] === bm[j]
            ? lcs[(i + 1) * (m + 1) + j + 1] + 1
            : Math.max(lcs[(i + 1) * (m + 1) + j], lcs[i * (m + 1) + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    let start: [number, number] | null = null;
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
      start ??= [i, j];
      if (lcs[(i + 1) * (m + 1) + j] >= lcs[i * (m + 1) + j + 1]) i++;
      else j++;
    }
    if (i < n || j < m) {
      start ??= [i, j];
      i = n;
      j = m;
    }
    close();
  }

  // Work on old + "\n", where every line ends in a newline, then map back
  const starts = [0];
  for (const line of a) starts.push(starts[starts.length - 1] + line.length + 1);
  const end = oldText.length + 1;
  return hunks.map(([aFrom, aTo, bFrom, bTo]) => {
    const from = starts[aFrom];
    const to = starts[aTo];
    const insert = b
      .slice(bFrom, bTo)
      .map((line) => line + "\n")
      .join("");
    if (to < end) return { from, to, insert };
    if (from === end) return { from: oldText.length, to: oldText.length, insert: "\n" + insert.slice(0, -1) };
    if (insert !== "") return { from, to: oldText.length, insert: insert.slice(0, -1) };
    // Dropping the last lines also drops the newline that ended the line before them
    return { from: Math.max(0, from - 1), to: oldText.length, insert: "" };
  });
}

export function applyChanges(text: string, changes: TextChange[]): string {
  let out = text;
  for (let k = changes.length - 1; k >= 0; k--) {
    const c = changes[k];
    out = out.slice(0, c.from) + c.insert + out.slice(c.to);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Running a note
// ---------------------------------------------------------------------------

export interface HttpResponse {
  status: number;
  json: unknown;
}

export interface NoteIO {
  /** Flush unsaved edits to disk: the server reads the note from there */
  save(): Promise<void>;
  /** The note text as the editor (or the file) holds it now */
  read(): Promise<string>;
  /** Replace the text with `next` if it still equals `expected`; false if it does not */
  apply(expected: string, next: string): Promise<boolean>;
}

export interface VaultIO {
  /** Create or update a file (and its folders); leaves an identical file alone */
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  /** Paths of the files directly in a folder; [] if it does not exist */
  list(folder: string): Promise<string[]>;
  remove(path: string): Promise<void>;
}

export interface RunDeps {
  settings: Pick<Settings, "serverUrl" | "secret" | "assetsFolder">;
  /** GET url; throws when the server cannot be reached */
  http(url: string, headers: Record<string, string>): Promise<HttpResponse>;
  note: NoteIO;
  vault: VaultIO;
  notify(message: string, timeoutMs: number): void;
  /** Called with the text the run is based on, once it is on disk */
  started?(snapshot: string): void;
}

export interface RunResponse {
  content: string;
  folder: string;
  images: ServerImage[];
  messages: { level: string; text: string }[];
}

export type RunResult = "applied" | "unchanged" | "stale" | "failed";

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null;
}

/** The /run body if it has the expected shape, else null */
export function parseRunResponse(json: unknown): RunResponse | null {
  if (!isObject(json) || json.ok !== true) return null;
  const { content, folder, images, messages } = json;
  if (typeof content !== "string" || typeof folder !== "string" || !SAFE_NAME.test(folder)) return null;
  if (!Array.isArray(images) || !Array.isArray(messages)) return null;
  const okImages = images.every(
    (i) =>
      isObject(i) &&
      typeof i.path === "string" &&
      typeof i.name === "string" &&
      SAFE_NAME.test(i.name) &&
      typeof i.data === "string",
  );
  const okMessages = messages.every((m) => isObject(m) && typeof m.level === "string" && typeof m.text === "string");
  if (!okImages || !okMessages) return null;
  return json as unknown as RunResponse;
}

/** A notification short enough for a phone: the first line and the end of a traceback */
export function formatMessage(text: string): string {
  const lines = text.trimEnd().split("\n");
  const kept = lines.length <= 10 ? lines : [lines[0], "…", ...lines.slice(-8)];
  const out = kept.join("\n");
  return out.length <= 1200 ? out : "…" + out.slice(-1199);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run the note's code blocks on the server (all of them, or those up to the block
 * whose closing fence is on `untilLine`) and bring the outputs into the note.
 */
export async function runNote(deps: RunDeps, notePath: string, untilLine?: number): Promise<RunResult> {
  const { settings } = deps;
  if (!settings.secret) {
    deps.notify("notebook: set the server secret in the plugin settings", ERROR_MS);
    return "failed";
  }
  await deps.note.save();
  const snapshot = await deps.note.read();
  deps.started?.(snapshot);

  const headers: Record<string, string> = {
    "X-Notebook-Secret": settings.secret,
    // Header values must be ASCII; the server decodes this
    "X-Notebook-Path": encodeURIComponent(notePath),
  };
  if (untilLine !== undefined) headers["X-Notebook-Line"] = String(untilLine);

  let res: HttpResponse;
  try {
    res = await deps.http(`${settings.serverUrl.replace(/\/+$/, "")}/run`, headers);
  } catch (err) {
    deps.notify(
      `notebook: server not reachable at ${settings.serverUrl}. Is it running in Termux?\n${errorText(err)}`,
      ERROR_MS,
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
  // Plots first, so the links never point at missing files
  for (const file of placed.files) await deps.vault.writeBinary(file.vaultPath, file.data);

  let result: RunResult = "unchanged";
  if (placed.content !== snapshot) {
    if (!(await deps.note.apply(snapshot, placed.content))) {
      deps.notify("notebook: the note changed while it ran, so the output was not inserted. Run it again.", WARN_MS);
      return "stale";
    }
    result = "applied";
  }

  // Plots of blocks that are gone or changed
  const keep = new Set(placed.files.map((f) => f.vaultPath));
  for (const path of await deps.vault.list(folder)) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!keep.has(path) && PLOT_NAME.test(name)) await deps.vault.remove(path);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

/** undefined: every block */
export type Until = number | undefined;

/** How long a block's button shows the outcome of the run that just covered it */
export const FLASH_MS = 1000;

/** Whether a run up to `until` includes the block whose closing fence is on endLine */
export function covers(until: Until, endLine: number): boolean {
  return until === undefined || endLine <= until;
}

function widen(a: Until, b: Until): Until {
  return a === undefined || b === undefined ? undefined : Math.max(a, b);
}

/**
 * One run per note at a time. A request that arrives mid-run is queued and runs
 * once the current one ends, widened to cover every request queued meanwhile.
 */
export class RunQueue {
  /** target: what is running now; queued/until: what runs next */
  private readonly active = new Map<string, { target: Until; queued: boolean; until: Until }>();
  private readonly runOne: (path: string, until: Until) => Promise<unknown>;
  private readonly changed: () => void;

  constructor(runOne: (path: string, until: Until) => Promise<unknown>, changed: () => void) {
    this.runOne = runOne;
    this.changed = changed;
  }

  isRunning(path: string): boolean {
    return this.active.has(path);
  }

  /** The blocks the current run of a note covers, or null when it is not running */
  current(path: string): { until: Until } | null {
    const state = this.active.get(path);
    return state ? { until: state.target } : null;
  }

  /** Resolves when this request has run, or right away if it was queued */
  async run(path: string, until?: number): Promise<void> {
    const current = this.active.get(path);
    if (current) {
      current.until = current.queued ? widen(current.until, until) : until;
      current.queued = true;
      return;
    }
    const state = { target: until as Until, queued: false, until: undefined as Until };
    this.active.set(path, state);
    this.changed();
    try {
      for (;;) {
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
}

/**
 * Blocks to show the output of once a run covers them: the block whose button
 * started the run, not every block the run passed through
 */
export class Reveals {
  private readonly pending = new Map<string, { key: string; endLine: number }[]>();

  add(path: string, key: string, endLine: number): void {
    const list = this.pending.get(path) ?? [];
    if (!list.some((r) => r.key === key)) list.push({ key, endLine });
    this.pending.set(path, list);
  }

  /** Keys of the blocks a finished run of `path` up to `until` covered; forgets them */
  take(path: string, until: Until): string[] {
    const list = this.pending.get(path);
    if (!list) return [];
    const done = list.filter((r) => covers(until, r.endLine));
    const rest = list.filter((r) => !covers(until, r.endLine));
    if (rest.length > 0) this.pending.set(path, rest);
    else this.pending.delete(path);
    return done.map((r) => r.key);
  }
}

/**
 * Decides when a save should run a note: only when its code changed since it was
 * opened or last run, so saves of prose, and of the outputs a run inserts, do not.
 */
export class AutoRun {
  private readonly seen = new Map<string, string>();

  remember(path: string, text: string): void {
    this.seen.set(path, codeSignature(text));
  }

  /** True when the code changed since it was last seen; records the new code */
  shouldRun(path: string, text: string): boolean {
    const signature = codeSignature(text);
    const previous = this.seen.get(path);
    this.seen.set(path, signature);
    return previous !== undefined && previous !== signature && signature !== "";
  }

  rename(from: string, to: string): void {
    const signature = this.seen.get(from);
    this.seen.delete(from);
    if (signature !== undefined) this.seen.set(to, signature);
  }
}
