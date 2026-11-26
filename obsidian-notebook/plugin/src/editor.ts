// Live preview and source mode. Under every python and julia block: the cell
// from ui.ts, a bar over the block's output box. In live preview the cell takes
// the place of the lines the notebook wrote under the block (status, markers,
// plot links, printed output, error); in source mode, or while the selection is
// in them, those lines stay text with the markers dimmed, and the bar sits above.
import { type EditorState, type Extension, type Range, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { editorInfoField, editorLivePreviewField } from "obsidian";
import { type CodeBlock, type OutputCell, type Until, covers, findCodeBlocks, outputCells } from "./core";
import { type BarState, type OutputView, flashFor, renderCell, runLabel } from "./ui";

export interface Host {
  /** Editors showing a note, so a change in run state can redraw them */
  views: Set<EditorView>;
  buttonsEnabled(): boolean;
  /** The blocks the note's current run covers, null when it is not running */
  running(path: string): { until: Until } | null;
  /** The note's last run, if it ended moments ago */
  justFinished(path: string): { until: Until } | null;
  /** Run up to a block; `key` (see hiddenKey) names the block whose button did it */
  runTo(path: string, endLine: number, key?: string): Promise<void>;
  /** Resource URL of a plot link in a note, null when the plot is not in the vault */
  resolveImage(target: string, sourcePath: string): string | null;
  /** Whether the user hid a block's output (keyed by note and code) */
  isHidden(key: string): boolean;
  setHidden(key: string, hidden: boolean): void;
}

/** Redraw without a document change (run started or ended, settings changed) */
export const refreshEffect = StateEffect.define<null>();

const markerLine = Decoration.line({ class: "notebook-marker" });

function notePath(state: EditorState): string | null {
  return state.field(editorInfoField, false)?.file?.path ?? null;
}

function isLive(state: EditorState): boolean {
  return state.field(editorLivePreviewField, false) === true;
}

/** Identifies a block across edits elsewhere in the note, for its hidden state */
export function hiddenKey(path: string, block: CodeBlock): string {
  return `${path}\u0000${block.lang}\u0000${block.code}`;
}

class CellWidget extends WidgetType {
  private readonly host: Host;
  private readonly endLine: number;
  private readonly key: string | null;
  private readonly bar: BarState | null;
  private readonly output: OutputView | null;
  private readonly hidden: boolean;
  private readonly signature: string;

  constructor(host: Host, endLine: number, key: string | null, bar: BarState | null, output: OutputView | null) {
    super();
    this.host = host;
    this.endLine = endLine;
    this.key = key;
    this.bar = bar;
    this.output = output;
    // Part of the signature, so a run that reveals the output redraws the cell
    this.hidden = key !== null && host.isHidden(key);
    this.signature = JSON.stringify({ endLine, key, bar, output, hidden: this.hidden });
  }

  eq(other: CellWidget): boolean {
    return other.signature === this.signature;
  }

  toDOM(view: EditorView): HTMLElement {
    return renderCell(
      {
        bar: this.bar,
        output: this.output,
        hidden: this.hidden,
        onRun: () => {
          // Read at click time: the field may not know the file when the cell is built
          const path = notePath(view.state);
          if (path) void this.host.runTo(path, this.endLine, this.key ?? undefined);
        },
        onToggle: (hidden) => {
          if (this.key !== null) this.host.setHidden(this.key, hidden);
          view.requestMeasure();
        },
      },
      // A plot changes the height once it loads, after the editor measured the cell
      () => view.requestMeasure(),
    );
  }
}

/** What the output box of a cell shows; null when there is nothing to show */
export function outputView(cell: OutputCell, path: string | null, host: Pick<Host, "resolveImage">): OutputView | null {
  if (cell.images.length === 0 && cell.text === null && cell.error === null) return null;
  return {
    images: cell.images.map((target) => (path === null ? null : host.resolveImage(target, path))),
    text: cell.text,
    error: cell.error,
  };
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
    const key = path === null ? null : hiddenKey(path, block);

    let bar: BarState | null = null;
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
        const decoration =
          bar || output
            ? Decoration.replace({ block: true, widget: new CellWidget(host, block.endLine, key, bar, output) })
            : Decoration.replace({ block: true });
        ranges.push(decoration.range(from, to));
        continue;
      }
      for (const [line, kind] of cell.kinds) {
        if (kind === "marker" || kind === "fence") ranges.push(markerLine.range(doc.line(line + 1).from));
      }
    }
    if (bar) {
      // No box to toggle here: the output, if any, is text below
      const widget = new CellWidget(host, block.endLine, key, bar, null);
      ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(doc.line(block.endLine + 1).to));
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
        // the cell opens up as text while the selection is in it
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
