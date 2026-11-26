// What goes under a python or julia block, shared by live preview (editor.ts) and
// reading view (main.ts): a bar (output toggle on the left, status and "Run to
// here" on the right) over the block's output box.
import { setIcon } from "obsidian";
import { type Lang, errorSummary, statusKind } from "./core";

export interface BarState {
  /** Last status the notebook wrote under the block */
  status: string | null;
  /** A run covering this block is in flight */
  running: boolean;
  /** A run covering this block just ended: flash its outcome */
  flash: "ok" | "failed" | null;
  label: string;
}

export interface OutputView {
  /** Resource URLs of the plots; null for a plot that is not in the vault */
  images: (string | null)[];
  text: string | null;
  error: string | null;
}

export interface CellState {
  /** null: no bar (run buttons turned off) */
  bar: BarState | null;
  /** null: no box (nothing to show, or the output is shown as text) */
  output: OutputView | null;
  /** The output box starts hidden */
  hidden: boolean;
  onRun(): void;
  onToggle(hidden: boolean): void;
}

const SVG = "http://www.w3.org/2000/svg";

const LANG_LABEL: Record<Lang, string> = { python: "Python", julia: "Julia" };

/** What the button of a block in `lang` does, for screen readers and tooltips */
export function runLabel(lang: Lang): string {
  return `Run every ${LANG_LABEL[lang]} block up to and including this one`;
}

// Tailwind's spinner: a faint ring with a quarter arc, turned by animate-spin
function spinner(): SVGSVGElement {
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

/** Outcome to flash for a block whose run just ended, from its new status */
export function flashFor(status: string | null): "ok" | "failed" | null {
  const kind = status ? statusKind(status) : null;
  return kind === "ok" || kind === "failed" ? kind : null;
}

/**
 * The outputs of one block (plots, printed text, then any error) in a box drawn
 * like an Obsidian code block: tinted green for output, red when it failed
 */
export function renderOutput(view: OutputView, onImageLoad?: () => void): HTMLElement {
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
    // Collapsed to the exception; open for the stack
    const details = box.createEl("details", { cls: "notebook-output-error" });
    details.createEl("summary", { text: errorSummary(view.error) });
    details.createEl("pre", { cls: "notebook-output-trace" }).createEl("code", { text: view.error });
  }
  return box;
}

function setToggle(toggle: HTMLButtonElement, hidden: boolean): void {
  toggle.empty();
  setIcon(toggle.createSpan({ cls: "notebook-run-icon" }), hidden ? "chevron-right" : "chevron-down");
  toggle.createSpan({ text: "Output" });
  toggle.setAttribute("aria-expanded", String(!hidden));
  toggle.setAttribute("aria-label", hidden ? "Show output" : "Hide output");
}

function renderBar(state: BarState, box: HTMLElement | null, onRun: () => void, onToggle: (hidden: boolean) => void): HTMLElement {
  const bar = createDiv({ cls: "notebook-run-bar" });
  // `hidden` is typed boolean | "until-found"; only true counts here
  const isHidden = () => box !== null && box.hidden === true;
  // Drives the toggle's opacity: shown, hidden, or nothing to toggle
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
      attr: { "data-state": statusKind(state.status), title: state.status },
    });
  }
  const button = group.createEl("button", {
    cls: "notebook-run-button",
    attr: { type: "button", "aria-label": state.label },
  });
  if (state.running) {
    button.disabled = true;
    button.addClass("is-running");
    button.appendChild(spinner());
    button.createSpan({ text: "Running…" });
  } else {
    setIcon(button.createSpan({ cls: "notebook-run-icon" }), "play");
    button.createSpan({ text: "Run to here" });
    if (state.flash) button.addClass(`is-flash-${state.flash}`);
  }
  button.addEventListener("click", (event) => {
    event.preventDefault();
    onRun();
  });
  return bar;
}

export function renderCell(state: CellState, onImageLoad?: () => void): HTMLElement {
  const cell = createDiv({ cls: "notebook-cell" });
  let box: HTMLElement | null = null;
  if (state.output) {
    box = renderOutput(state.output, onImageLoad);
    box.hidden = state.hidden;
  }
  if (state.bar) cell.appendChild(renderBar(state.bar, box, state.onRun, state.onToggle));
  if (box) cell.appendChild(box);
  return cell;
}
