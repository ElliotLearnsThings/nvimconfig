"use strict";
// Markdown -> standalone HTML for chromium to print. Called with one JSON
// argument (see init.lua). Everything it needs is inlined, because the page is
// loaded from file:// where fonts and stylesheets are blocked by CORS.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const cfg = JSON.parse(process.argv[2]);
const req = require("node:module").createRequire(path.join(cfg.home, "package.json"));
const mod = (name) => {
  const m = req(name);
  return m.default ?? m;
};

const MarkdownIt = mod("markdown-it");
const katex = mod("@vscode/markdown-it-katex");
const taskLists = mod("markdown-it-task-lists");
const footnote = mod("markdown-it-footnote");
const hljs = mod("highlight.js");

const b64 = (file) => fs.readFileSync(file).toString("base64");
const warn = (msg) => process.stderr.write("md2pdf: warn: " + msg + "\n");

// The notebook plugin writes status/output markers around results; keep the
// image and the text, drop the plumbing. Fences are tracked so that a marker
// shown inside a code block is left alone.
//
// Page directives, each alone on its line, never printed:
//   ![new-page]       what follows starts on a new page (also \newpage)
//   ![center](1,3-4)  centre the content of pages 1, 3 and 4
//   ![center]         centre the page the directive is on
// Pages are counted by those breaks: page 1 runs up to the first ![new-page].
const PAGE_MARK = "<!--md2pdf-page-->";

function parsePages(spec, centered) {
  for (const part of spec.split(",")) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) {
      if (part.trim()) warn("![center]: ignoring page '" + part.trim() + "'");
      continue;
    }
    const from = Number(m[1]);
    const to = Math.min(Number(m[2] ?? m[1]), from + 999);
    for (let n = from; n <= to; n++) centered.add(n);
  }
}

function preprocess(src, centered) {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let fence = null;
  let inStdout = false;
  let firstFence = false;
  let i = 0;
  let page = 1;

  if (lines[0] && /^---\s*$/.test(lines[0])) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(---|\.\.\.)\s*$/.test(lines[j])) {
        i = j + 1;
        break;
      }
    }
  }

  for (; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const m = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len) fence = null;
      out.push(line);
      continue;
    }
    const t = line.trim();
    if (t.startsWith("<!-- notebook-status:")) continue;
    if (t === "<!-- notebook-output -->" || t === "<!-- /notebook-output -->") continue;
    if (t === "<!-- notebook-stdout -->") {
      inStdout = true;
      firstFence = true;
      continue;
    }
    if (t === "<!-- /notebook-stdout -->") {
      inStdout = false;
      continue;
    }
    if (inStdout && /^!\[answer\]\s*$/.test(line)) continue;

    const open = line.match(/^( {0,3})(`{3,}|~{3,})/);
    if (open) {
      fence = { ch: open[2][0], len: open[2].length };
      if (inStdout && firstFence) {
        firstFence = false;
        out.push(open[1] + open[2] + "nb-stdout");
        continue;
      }
      out.push(line);
      continue;
    }
    if (/^ {0,3}(!\[new-page\]|\\newpage|\\pagebreak)\s*$/.test(line)) {
      page++;
      out.push("", PAGE_MARK, "");
      continue;
    }
    const center = line.match(/^ {0,3}!\[center\](?:\(([^)]*)\))?\s*$/);
    if (center) {
      if (center[1] === undefined) centered.add(page);
      else parsePages(center[1], centered);
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

const md = new MarkdownIt({
  html: true,
  linkify: true,
  highlight(code, lang) {
    if (lang && hljs.getLanguage(lang)) {
      return (
        '<pre class="hljs"><code>' +
        hljs.highlight(code, { language: lang, ignoreIllegals: true }).value +
        "</code></pre>"
      );
    }
    return "";
  },
})
  .use(katex, { throwOnError: false, macros: {} })
  .use(taskLists)
  .use(footnote);

// ![name](src) prints the name under the image. The name is rendered as
// inline markdown, so it can hold math or emphasis; an empty one adds nothing.
const defaultImage = md.renderer.rules.image;
md.renderer.rules.image = (toks, idx, options, e, self) => {
  const img = defaultImage(toks, idx, options, e, self);
  const children = toks[idx].children || [];
  if (!toks[idx].content.trim()) return img;
  return (
    '<span class="fig">' + img + '<span class="caption">' + self.renderInline(children, options, e) + "</span></span>"
  );
};

const sh = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      resolve(err ? (stderr || String(err)).trim() : null);
    });
  });

// Content-addressed so an unchanged diagram is never rendered twice, across
// documents and sessions.
async function renderMermaid(tokens) {
  fs.mkdirSync(cfg.mermaidCache, { recursive: true });
  const jobs = [];
  const results = new Map();
  for (const tok of tokens) {
    if (tok.type !== "fence" || tok.info.trim().split(/\s+/)[0] !== "mermaid") continue;
    const sha = crypto
      .createHash("sha256")
      .update(cfg.mermaidTheme + "\0" + tok.content)
      .digest("hex");
    tok.meta = { sha };
    const svg = path.join(cfg.mermaidCache, sha + ".svg");
    if (results.has(sha) || fs.existsSync(svg)) continue;
    results.set(sha, null);
    jobs.push(async () => {
      const mmd = path.join(cfg.mermaidCache, sha + ".mmd");
      fs.writeFileSync(mmd, tok.content);
      const err = await sh("mmdc", ["-i", mmd, "-o", svg, "-t", cfg.mermaidTheme, "-b", "white", "-I", "mmd-" + sha.slice(0, 8), "-q"]);
      if (err) results.set(sha, err);
    });
  }
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) await jobs[next++]();
  };
  await Promise.all([worker(), worker()]);
  return results;
}

async function main() {
  const centered = new Set();
  const src = preprocess(fs.readFileSync(cfg.input, "utf8"), centered);
  const env = {};
  const tokens = md.parse(src, env);
  const mermaidErrors = await renderMermaid(tokens);

  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (toks, idx, options, e, self) => {
    const tok = toks[idx];
    const lang = tok.info.trim().split(/\s+/)[0];
    if (lang === "mermaid") {
      const svgFile = path.join(cfg.mermaidCache, tok.meta.sha + ".svg");
      if (fs.existsSync(svgFile)) {
        const svg = fs.readFileSync(svgFile, "utf8").replace(/^<\?xml[^>]*\?>\s*/, "");
        return '<figure class="mermaid">' + svg + "</figure>\n";
      }
      const err = (mermaidErrors.get(tok.meta.sha) || "mmdc produced no output").split("\n").slice(0, 4).join("\n");
      warn("mermaid diagram failed: " + err.split("\n")[0]);
      return (
        '<pre class="mermaid-error">' + md.utils.escapeHtml(err) + "\n\n" + md.utils.escapeHtml(tok.content) + "</pre>\n"
      );
    }
    if (lang === "nb-stdout") {
      return '<pre class="nb-stdout"><code>' + md.utils.escapeHtml(tok.content) + "</code></pre>\n";
    }
    return defaultFence(toks, idx, options, e, self);
  };

  const pages = md.renderer.render(tokens, md.options, env).split(PAGE_MARK);
  for (const n of centered) {
    if (n < 1 || n > pages.length) warn("![center]: there is no page " + n + " (document has " + pages.length + ")");
  }
  const body = pages
    .map((html, n) => '<section class="page' + (centered.has(n + 1) ? " center" : "") + '">\n' + html + "\n</section>")
    .join("\n");

  const katexDist = path.dirname(req.resolve("katex/package.json")) + "/dist";
  const katexCss = fs.readFileSync(path.join(katexDist, "katex.min.css"), "utf8").replace(
    /url\(fonts\/([\w-]+)\.woff2\) format\("woff2"\)(,url\([^)]*\) format\("[^"]*"\))*/g,
    (_, n) => "url(data:font/woff2;base64," + b64(path.join(katexDist, "fonts", n + ".woff2")) + ') format("woff2")',
  );
  const hljsCss = fs.readFileSync(
    path.join(path.dirname(req.resolve("highlight.js/package.json")), "styles", "github.min.css"),
    "utf8",
  );
  const css = [katexCss, hljsCss, fs.readFileSync(cfg.css, "utf8")].join("\n");

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<base href="${pathToFileURL(cfg.base).href}/">
<title>${md.utils.escapeHtml(cfg.title)}</title>
<style>@page{size:${cfg.paper}}</style>
<style>${css}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
  fs.writeFileSync(cfg.output, html);
}

main().catch((e) => {
  process.stderr.write("md2pdf: " + (e && e.stack ? e.stack : String(e)) + "\n");
  process.exit(1);
});
