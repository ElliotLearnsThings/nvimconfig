// Live preview and source mode. Under every python and julia block: a "Run to
// here" bar with the block's last status. In live preview the lines the notebook
// wrote under the block (status comment, markers, plot links, printed output) are
// drawn as one output box; in source mode, or while the selection is in them,
// they stay as text and only the markers are dimmed.
import { type EditorState, type Extension, type Range, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { editorInfoField, editorLivePreviewField } from "obsidian";
import { type Lang, type Until, covers, findCodeBlocks, outputCells } from "./core";
import { type OutputView, flashFor, renderOutput, renderRunBar } from "./ui";

export interface Host {
  /** Editors showing a note, so a change in run state can redraw them */
  views: Set<EditorView>;
  buttonsEnabled(): boolean;
  /** The blocks the note's current run covers, null when it is not running */
  running(path: string): { until: Until } | null;
  /** The note's last run, if it ended moments ago */
  justFinished(path: string): { until: Until } | null;
  runTo(path: string, endLine: number): Promise<void>;
  /** Resource URL of a plot link in a note, null when the plot is not in the vault */
  resolveImage(target: string, sourcePath: string): string | null;
}

/** Redraw without a document change (run started or ended, settings changed) */
export const refreshEffect = StateEffect.define<null>();

const LANG_LABEL: Record<Lang, string> = { python: "Python", julia: "Julia" };

const markerLine = Decoration.line({ class: "notebook-marker" });

function notePath(state: EditorState): string | null {
  return state.field(editorInfoField, false)?.file?.path ?? null;
}

function isLive(state: EditorState): boolean {
  return state.field(editorLivePreviewField, false) === true;
}

class BarWidget extends WidgetType {
  private readonly host: Host;
  private readonly endLine: number;
  private readonly lang: Lang;
  private readonly status: string | null;
  private readonly running: boolean;
  private readonly flash: "ok" | "failed" | null;

  constructor(host: Host, endLine: number, lang: Lang, status: string | null, running: boolean, flash: "ok" | "failed" | null) {
    super();
    this.host = host;
    this.endLine = endLine;
    this.lang = lang;
    this.status = status;
    this.running = running;
    this.flash = flash;
  }

  eq(other: BarWidget): boolean {
    return (
      other.endLine === this.endLine &&
      other.lang === this.lang &&
      other.status === this.status &&
      other.running === this.running &&
      other.flash === this.flash
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const state = {
      status: this.status,
      running: this.running,
      flash: this.flash,
      label: `Run every ${LANG_LABEL[this.lang]} block up to and including this one`,
    };
    return renderRunBar(state, () => {
      // Read at click time: the field may not know the file when the bar is built
      const path = notePath(view.state);
      if (path) void this.host.runTo(path, this.endLine);
    });
  }
}

class OutputWidget extends WidgetType {
  private readonly output: OutputView;
  private readonly key: string;

  constructor(output: OutputView) {
    super();
    this.output = output;
    this.key = JSON.stringify(output);
  }

  eq(other: OutputWidget): boolean {
    return other.key === this.key;
  }

  toDOM(view: EditorView): HTMLElement {
    const cell = createDiv({ cls: "notebook-output-cell" });
    // A plot changes the height once it loads, after the editor measured the box
    cell.appendChild(renderOutput(this.output, () => view.requestMeasure()));
    return cell;
  }
}

function build(state: EditorState, host: Host): DecorationSet {
  const doc = state.doc;
  const path = notePath(state);
  const live = isLive(state);
  const text = doc.toString();
  const lines = text.split("\n");
  const blocks = findCodeBlocks(text);
  const cells = new Map(outputCells(lines, blocks).map((c) => [c.endLine, c]));
  const run = path === null ? null : host.running(path);
  const done = path === null ? null : host.justFinished(path);
  const ranges: Range<Decoration>[] = [];

  for (const block of blocks) {
    if (block.endLine >= doc.lines) continue;
    const cell = cells.get(block.endLine);
    const status = cell?.status ?? null;

    if (host.buttonsEnabled()) {
      const running = run !== null && covers(run.until, block.endLine);
      const flash = !running && done !== null && covers(done.until, block.endLine) ? flashFor(status) : null;
      const widget = new BarWidget(host, block.endLine, block.lang, status, running, flash);
      ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(doc.line(block.endLine + 1).to));
    }

    if (!cell) continue;
    const from = doc.line(cell.from + 1).from;
    const to = doc.line(cell.to + 1).to;
    const touched = state.selection.ranges.some((r) => r.from <= to && r.to >= from);
    if (live && !touched) {
      if (cell.images.length > 0 || cell.text !== null) {
        const output = {
          images: cell.images.map((target) => (path === null ? null : host.resolveImage(target, path))),
          text: cell.text,
        };
        ranges.push(Decoration.replace({ block: true, widget: new OutputWidget(output) }).range(from, to));
      } else {
        // only a status comment: the bar shows it
        ranges.push(Decoration.replace({ block: true }).range(from, to));
      }
    } else {
      for (const [line, kind] of cell.kinds) {
        if (kind === "marker" || kind === "fence") ranges.push(markerLine.range(doc.line(line + 1).from));
      }
    }
  }
  return Decoration.set(ranges, true);
}

export function notebookExtension(host: Host): Extension {
  // Block widgets and replaced lines have to come from a state field
  const field = StateField.define<DecorationSet>({
    create: (state) => build(state, host),
    update(value, tr) {
      const rebuild =
        tr.docChanged ||
        tr.effects.some((e) => e.is(refreshEffect)) ||
        isLive(tr.startState) !== isLive(tr.state) ||
        // the output box opens up as text while the selection is in it
        (tr.selection !== undefined && isLive(tr.state));
      return rebuild ? build(tr.state, host) : value;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  const tracker = ViewPlugin.define((view) => {
    host.views.add(view);
    return { destroy: () => host.views.delete(view) };
  });
  return [field, tracker];
}
