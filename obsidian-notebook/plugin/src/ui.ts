// The "Run to here" bar, shared by live preview (editor.ts) and reading view (main.ts)
import { setIcon } from "obsidian";
import { type Lang, statusKind } from "./core";

export interface BarState {
  /** Last status the notebook wrote under the block */
  status: string | null;
  /** A run covering this block is in flight */
  running: boolean;
  /** A run covering this block just ended: flash its outcome */
  flash: "ok" | "failed" | null;
  label: string;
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

export interface OutputView {
  /** Resource URLs of the plots; null for a plot that is not in the vault */
  images: (string | null)[];
  text: string | null;
}

/**
 * The outputs of one block (plots, then printed text) in a box drawn like an
 * Obsidian code block, tinted green so it reads as output rather than code
 */
export function renderOutput(view: OutputView, onImageLoad?: () => void): HTMLElement {
  const box = createDiv({ cls: "notebook-output" });
  box.createSpan({ cls: "notebook-output-flair", text: "Output" });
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
  return box;
}

export function renderRunBar(state: BarState, onClick: () => void): HTMLElement {
  const bar = createDiv({ cls: "notebook-run-bar" });
  if (state.status) {
    bar.createSpan({
      cls: "notebook-run-status",
      text: state.status,
      attr: { "data-state": statusKind(state.status), title: state.status },
    });
  }
  const button = bar.createEl("button", {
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
    onClick();
  });
  return bar;
}
