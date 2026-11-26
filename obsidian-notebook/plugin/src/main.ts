// Notebook runner: runs a note's python and julia blocks through the notebook
// server in Termux (obsidian-notebook/server), which drives the same Neovim
// notebook code as saving the note in Neovim, and brings back the statuses,
// printed output and plots.
import type { EditorView } from "@codemirror/view";
import {
  type App,
  type MarkdownPostProcessorContext,
  MarkdownView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  normalizePath,
  requestUrl,
} from "obsidian";
import {
  AutoRun,
  DEFAULT_SETTINGS,
  ERROR_MS,
  FLASH_MS,
  MIN_AUTO_RUN_DELAY_MS,
  type NoteIO,
  type RunDeps,
  RunQueue,
  type Settings,
  type Until,
  type VaultIO,
  covers,
  diffText,
  findCodeBlocks,
  outputCells,
  runNote,
  sameBytes,
  statusAfter,
  untilLineForCursor,
} from "./core";
import { type Host, notebookExtension, refreshEffect } from "./editor";
import { flashFor, renderOutput, renderRunBar } from "./ui";

function isNote(file: unknown): file is TFile {
  return file instanceof TFile && file.extension === "md";
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

export default class NotebookPlugin extends Plugin implements Host {
  settings: Settings = { ...DEFAULT_SETTINGS };
  views = new Set<EditorView>();
  private queue = new RunQueue(
    (path, until) => this.runOnce(path, until),
    () => this.refreshViews(),
  );
  private auto = new AutoRun();
  private timers = new Map<string, number>();
  /** When each note's last run ended, and what it covered */
  private finished = new Map<string, { at: number; until: Until }>();

  async onload(): Promise<void> {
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
      },
    });
    this.addCommand({
      id: "run-to-cursor",
      name: "Run up to the block at the cursor",
      editorCheckCallback: (checking, editor, ctx) => {
        if (!isNote(ctx.file)) return false;
        if (checking) return true;
        const until = untilLineForCursor(editor.getValue(), editor.getCursor().line);
        if (until === null) new Notice("notebook: no code block at or above the cursor");
        else void this.queue.run(ctx.file.path, until);
        return true;
      },
    });
    this.addCommand({
      id: "toggle-auto-run",
      name: "Toggle auto-run on save",
      callback: async () => {
        this.settings.autoRun = !this.settings.autoRun;
        await this.saveSettings();
        new Notice(`notebook: auto-run ${this.settings.autoRun ? "on" : "off"}`);
      },
    });

    // Auto-run compares against the code as it was when the note was opened
    this.registerEvent(this.app.workspace.on("file-open", (file) => void this.remember(file)));
    this.registerEvent(this.app.vault.on("modify", (file) => this.onModify(file)));
    this.registerEvent(this.app.vault.on("rename", (file, old) => this.auto.rename(old, file.path)));
    this.app.workspace.onLayoutReady(() => {
      for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
        if (leaf.view instanceof MarkdownView) void this.remember(leaf.view.file);
      }
    });
  }

  onunload(): void {
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
  }

  async loadSettings(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<Settings> | null) };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.refreshViews();
  }

  // Host (the editor bars)

  buttonsEnabled(): boolean {
    return this.settings.showButtons;
  }

  running(path: string): { until: Until } | null {
    return this.queue.current(path);
  }

  justFinished(path: string): { until: Until } | null {
    const last = this.finished.get(path);
    return last && Date.now() - last.at < FLASH_MS ? { until: last.until } : null;
  }

  runTo(path: string, endLine: number): Promise<void> {
    return this.queue.run(path, endLine);
  }

  resolveImage(target: string, sourcePath: string): string | null {
    let path = target;
    try {
      path = decodeURIComponent(target);
    } catch {
      // not percent-encoded
    }
    // A plot the server has not copied in yet (the note was run in Neovim)
    if (path.startsWith("/")) return null;
    const file =
      this.app.metadataCache.getFirstLinkpathDest(path, sourcePath) ??
      this.app.vault.getAbstractFileByPath(normalizePath(path));
    return file instanceof TFile ? this.app.vault.getResourcePath(file) : null;
  }

  private refreshViews(): void {
    for (const view of this.views) view.dispatch({ effects: refreshEffect.of(null) });
  }

  // Auto-run

  private async remember(file: TFile | null): Promise<void> {
    if (!isNote(file)) return;
    try {
      this.auto.remember(file.path, await this.app.vault.cachedRead(file));
    } catch (err) {
      console.error("notebook: could not read", file.path, err);
    }
  }

  private onModify(file: unknown): void {
    if (!this.settings.autoRun || !isNote(file) || !this.viewFor(file)) return;
    window.clearTimeout(this.timers.get(file.path));
    const delay = Math.max(MIN_AUTO_RUN_DELAY_MS, this.settings.autoRunDelayMs);
    const timer = window.setTimeout(async () => {
      this.timers.delete(file.path);
      try {
        if (this.auto.shouldRun(file.path, await this.app.vault.read(file))) void this.queue.run(file.path);
      } catch (err) {
        // deleted or renamed since the save
        console.error("notebook: auto-run skipped", file.path, err);
      }
    }, delay);
    this.timers.set(file.path, timer);
  }

  // Reading view: the same output box and bars as live preview

  private decorateReading(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
    const info = ctx.getSectionInfo(el);
    if (!info) return;
    const lines = info.text.split("\n");
    const blocks = findCodeBlocks(info.text);
    const cells = outputCells(lines, blocks);

    // Sections the notebook wrote: the one holding the first output becomes the
    // box, the rest (comments, ![answer], the printed output's code block) go
    const cell = cells.find((c) => c.from <= info.lineStart && info.lineStart <= c.to);
    if (cell) {
      if (cell.head !== null && info.lineStart <= cell.head && cell.head <= info.lineEnd) {
        el.empty();
        el.appendChild(
          renderOutput({
            images: cell.images.map((target) => this.resolveImage(target, ctx.sourcePath)),
            text: cell.text,
          }),
        );
      } else {
        el.addClass("notebook-hidden");
      }
      return;
    }

    if (!this.settings.showButtons) return;
    const pres = Array.from(el.querySelectorAll("pre"));
    const inSection = blocks.filter((b) => b.startLine >= info.lineStart && b.endLine <= info.lineEnd);
    inSection.forEach((block, k) => {
      const pre = pres[k];
      if (!pre) return;
      const label = `Run every ${block.lang === "python" ? "Python" : "Julia"} block up to and including this one`;
      const draw = (status: string | null, running: boolean, flash: "ok" | "failed" | null): HTMLElement =>
        renderRunBar({ status, running, flash, label }, async () => {
          const pending = draw(status, true, null);
          bar.replaceWith(pending);
          bar = pending;
          let now = status;
          try {
            await this.queue.run(ctx.sourcePath, block.endLine);
            // The view redraws when the run changed the note; this covers the rest
            const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
            if (isNote(file)) now = statusAfter((await this.app.vault.cachedRead(file)).split("\n"), block.endLine);
          } catch (err) {
            console.error("notebook:", err);
          }
          const done = draw(now, false, flashFor(now));
          bar.replaceWith(done);
          bar = done;
        });
      const last = this.justFinished(ctx.sourcePath);
      const status = cells.find((c) => c.endLine === block.endLine)?.status ?? null;
      const flash = last && covers(last.until, block.endLine) ? flashFor(status) : null;
      let bar = draw(status, false, flash);
      pre.insertAdjacentElement("afterend", bar);
    });
  }

  // Running

  private async runOnce(path: string, until: Until): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    try {
      if (isNote(file)) await runNote(this.deps(file), path, until);
    } finally {
      this.finished.set(path, { at: Date.now(), until });
    }
  }

  private deps(file: TFile): RunDeps {
    return {
      settings: this.settings,
      http: async (url, headers) => {
        const res = await requestUrl({ url, method: "GET", headers, throw: false });
        let json: unknown = null;
        try {
          json = res.json;
        } catch {
          // not JSON: runNote reports the status instead
        }
        return { status: res.status, json };
      },
      note: this.noteIO(file),
      vault: this.vaultIO(),
      notify: (message, timeout) => new Notice(message, timeout),
      // Saving for the run fires a modify; it must not queue an auto-run behind it
      started: (snapshot) => this.auto.remember(file.path, snapshot),
    };
  }

  private viewFor(file: TFile): MarkdownView | null {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) return leaf.view;
    }
    return null;
  }

  private noteIO(file: TFile): NoteIO {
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
          // Edit in place, so the cursor and scroll stay put
          const editor = view.editor;
          if (editor.getValue() !== expected) return false;
          editor.transaction({
            changes: diffText(expected, next).map((c) => ({
              from: editor.offsetToPos(c.from),
              to: editor.offsetToPos(c.to),
              text: c.insert,
            })),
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
      },
    };
  }

  private vaultIO(): VaultIO {
    const vault = this.app.vault;
    return {
      writeBinary: async (path, data) => {
        path = normalizePath(path);
        await this.ensureFolder(path.slice(0, path.lastIndexOf("/")));
        const existing = vault.getAbstractFileByPath(path);
        if (existing instanceof TFile) {
          const old = new Uint8Array(await vault.readBinary(existing));
          if (!sameBytes(old, data)) await vault.modifyBinary(existing, toArrayBuffer(data));
        } else {
          await vault.createBinary(path, toArrayBuffer(data));
        }
      },
      list: async (folder) => {
        const found = vault.getAbstractFileByPath(normalizePath(folder));
        if (!(found instanceof TFolder)) return [];
        return found.children.filter((c): c is TFile => c instanceof TFile).map((c) => c.path);
      },
      remove: async (path) => {
        const found = vault.getAbstractFileByPath(path);
        if (found instanceof TFile) await vault.delete(found);
      },
    };
  }

  private async ensureFolder(folder: string): Promise<void> {
    let current = "";
    for (const part of folder.split("/").filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (this.app.vault.getAbstractFileByPath(current)) continue;
      try {
        await this.app.vault.createFolder(current);
      } catch (err) {
        // created meanwhile by another run
        if (!this.app.vault.getAbstractFileByPath(current)) throw err;
      }
    }
  }
}

class NotebookSettingTab extends PluginSettingTab {
  private readonly plugin: NotebookPlugin;

  constructor(app: App, plugin: NotebookPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    const settings = this.plugin.settings;
    const save = () => this.plugin.saveSettings();
    containerEl.empty();

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Where the notebook server in Termux listens.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.serverUrl)
          .setValue(settings.serverUrl)
          .onChange(async (value) => {
            settings.serverUrl = value.trim() || DEFAULT_SETTINGS.serverUrl;
            await save();
          }),
      );
    new Setting(containerEl)
      .setName("Secret")
      .setDesc("The NOTEBOOK_SECRET the server was started with.")
      .addText((text) => {
        text.inputEl.type = "password";
        text.setValue(settings.secret).onChange(async (value) => {
          settings.secret = value.trim();
          await save();
        });
      });
    new Setting(containerEl)
      .setName("Connection")
      .setDesc("Check that the server is up and accepts the secret.")
      .addButton((button) =>
        button.setButtonText("Test").onClick(async () => {
          try {
            const res = await requestUrl({
              url: `${settings.serverUrl.replace(/\/+$/, "")}/health`,
              headers: { "X-Notebook-Secret": settings.secret },
              throw: false,
            });
            const ok = res.status === 200 && res.json?.secret_ok === true;
            new Notice(ok ? "notebook: server reachable, secret accepted" : `notebook: server answered, but the secret was refused (HTTP ${res.status})`);
          } catch (err) {
            new Notice(`notebook: server not reachable at ${settings.serverUrl}\n${String(err)}`, ERROR_MS);
          }
        }),
      );
    new Setting(containerEl)
      .setName("Plot folder")
      .setDesc("Vault folder plots are copied into, one subfolder per note.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.assetsFolder)
          .setValue(settings.assetsFolder)
          .onChange(async (value) => {
            settings.assetsFolder = normalizePath(value.trim() || DEFAULT_SETTINGS.assetsFolder);
            await save();
          }),
      );
    new Setting(containerEl)
      .setName("Auto-run")
      .setDesc("Run a note's code blocks when a save changes its code.")
      .addToggle((toggle) =>
        toggle.setValue(settings.autoRun).onChange(async (value) => {
          settings.autoRun = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName("Auto-run delay")
      .setDesc(`Milliseconds to wait after a save before running (at least ${MIN_AUTO_RUN_DELAY_MS}).`)
      .addText((text) => {
        text.inputEl.type = "number";
        text.setValue(String(settings.autoRunDelayMs)).onChange(async (value) => {
          const ms = Number(value);
          if (Number.isFinite(ms) && ms >= 0) {
            settings.autoRunDelayMs = ms;
            await save();
          }
        });
      });
    new Setting(containerEl)
      .setName("Run buttons")
      .setDesc("Show a Run to here button under each python and julia block.")
      .addToggle((toggle) =>
        toggle.setValue(settings.showButtons).onChange(async (value) => {
          settings.showButtons = value;
          await save();
        }),
      );
  }
}
