local M = {}

-- Markdown buffer -> PDF. node (render.cjs) turns the buffer text into one
-- self-contained HTML page, headless chromium prints it, and the result opens
-- in the config/pdf viewer. Save the preview buffer (:w) to keep the PDF.

local uv = vim.uv or vim.loop

M.opts = {
  paper = "A4",
  open = "vsplit", -- "vsplit" | "tab" | "current"
  keymap = "<leader>me",
  browser = nil, -- nil: first of BROWSERS found
  mermaid_theme = "default",
}

-- Termux's build first: on Android kernels with a 39-bit address space, desktop
-- arm64 chromium (e.g. Debian's, inside proot) dies with SIGTRAP before it can
-- print, while the Android build runs fine from inside the proot as well.
local BROWSERS = {
  "/data/data/com.termux/files/usr/bin/chromium-browser",
  "chromium",
  "chromium-browser",
  "google-chrome",
}

local function browser()
  if M.opts.browser then
    return M.opts.browser
  end
  for _, b in ipairs(BROWSERS) do
    if vim.fn.executable(b) == 1 then
      return b
    end
  end
  return "chromium"
end

local plugin_dir = vim.fs.dirname(debug.getinfo(1, "S").source:sub(2))

local DEPS = {
  private = true,
  dependencies = {
    ["markdown-it"] = "^14.1.0",
    ["@vscode/markdown-it-katex"] = "^1.1.0",
    ["katex"] = "^0.16.0",
    ["highlight.js"] = "^11.10.0",
    ["markdown-it-task-lists"] = "^2.1.1",
    ["markdown-it-footnote"] = "^4.0.0",
  },
}

local jobs = {} ---@type table<integer, table>
local profile ---@type string? one chromium profile per session
local installing ---@type fun()[]? callbacks waiting on a running npm install

local function notify(msg, level)
  vim.notify("md2pdf: " .. msg, level or vim.log.levels.INFO)
end

local function first_lines(text, n)
  local out = {}
  for line in (text or ""):gmatch("[^\n]+") do
    out[#out + 1] = line
    if #out >= n then
      break
    end
  end
  return table.concat(out, "\n")
end

local function progress(msg, percent, status)
  local ok = pcall(vim.api.nvim_echo, { { "md2pdf: " .. msg } }, false, {
    id = "md2pdf.progress",
    kind = "progress",
    source = "md2pdf",
    status = status or "running",
    percent = percent,
  })
  if not ok and status == nil then
    return
  end
  if not ok then
    notify(msg)
  end
end

local function pdf_path(job)
  return job.dir .. "/" .. job.stem .. ".pdf"
end

---------------------------------------------------------------------------
-- Save / discard
---------------------------------------------------------------------------

-- Runs inside BufWriteCmd and must be synchronous: on :wq the buffer is wiped
-- right after, which deletes the job dir the PDF is copied from.
local function save(job, target)
  local t = target
  if not t then
    t = vim.fn.input({
      prompt = "Save PDF as: ",
      default = vim.fn.fnamemodify(job.srcdir .. "/" .. job.stem .. ".pdf", ":~:."),
      completion = "file",
      cancelreturn = "",
    })
  end
  if t == "" then
    return notify("not saved")
  end
  local p = vim.fs.normalize(vim.fn.fnamemodify(vim.fn.expand(t), ":p"))
  if vim.fn.fnamemodify(p, ":e") == "" then
    p = p .. ".pdf"
  end
  if uv.fs_stat(p) and vim.fn.confirm("Overwrite " .. p .. "?", "&Yes\n&No", 2) ~= 1 then
    return notify("not saved")
  end
  vim.fn.mkdir(vim.fs.dirname(p), "p")
  local ok, err = uv.fs_copyfile(pdf_path(job), p)
  if not ok then
    return notify("save failed: " .. tostring(err), vim.log.levels.ERROR)
  end
  notify("saved " .. vim.fn.fnamemodify(p, ":~"))
end

local function discard(job)
  job.dead = true
  for _, p in pairs(job.procs) do
    pcall(p.kill, p, 15)
  end
  job.procs = {}
  vim.fs.rm(job.dir, { recursive = true, force = true })
  jobs[job.src] = nil
end

---------------------------------------------------------------------------
-- Pipeline
---------------------------------------------------------------------------

local function finish(job)
  job.running = false
  if job.pending and not job.dead then
    job.pending = false
    vim.schedule(function()
      M.render(job.src)
    end)
  end
end

local function fail(job, msg, stderr)
  progress("failed", nil, "failed")
  notify(msg .. (stderr and stderr ~= "" and ("\n" .. first_lines(stderr, 20)) or ""), vim.log.levels.ERROR)
  finish(job)
end

-- Runs cmd, calls cb(res) on the main loop; never calls it for a discarded job.
local function sys(job, cmd, opts, cb)
  job.seq = (job.seq or 0) + 1
  local key = job.seq
  local ok, obj = pcall(vim.system, cmd, vim.tbl_extend("force", { text = true }, opts), function(res)
    vim.schedule(function()
      job.procs[key] = nil
      if not job.dead then
        cb(res)
      end
    end)
  end)
  if not ok then
    cb({ code = 127, stderr = tostring(obj), stdout = "" })
    return
  end
  job.procs[key] = obj
end

local function ensure_deps(job, cb)
  local data = vim.fn.stdpath("data") .. "/md2pdf"
  local json = vim.json.encode(DEPS)
  local stamp = data .. "/.deps-" .. vim.fn.sha256(json):sub(1, 8)
  if uv.fs_stat(stamp) then
    return cb(data)
  end
  local function done(err)
    local waiters = installing or {}
    installing = nil
    for _, w in ipairs(waiters) do
      w(err)
    end
  end
  if installing then
    table.insert(installing, function(err)
      if err then
        return fail(job, "npm install failed (first run needs network)", err)
      end
      cb(data)
    end)
    return
  end
  installing = {}
  progress("installing node dependencies (first run)", 5)
  vim.fn.mkdir(data, "p")
  vim.fn.writefile({ json }, data .. "/package.json")
  sys(job, { "npm", "install", "--no-audit", "--no-fund", "--loglevel=error" }, { cwd = data, timeout = 300000 }, function(res)
    if res.code ~= 0 then
      done(res.stderr)
      return fail(job, "npm install failed (first run needs network)", res.stderr)
    end
    vim.fn.writefile({}, stamp)
    done(nil)
    cb(data)
  end)
end

local function show(job)
  local pdf = require("config.pdf")
  local pdfpath = pdf_path(job)
  if job.preview and vim.api.nvim_buf_is_valid(job.preview) then
    pdf.reload(job.preview)
    progress("done", 100, "success")
    return finish(job)
  end
  local prev = vim.api.nvim_get_current_win()
  local mode = M.opts.open
  if mode == "vsplit" then
    vim.cmd("botright vsplit")
  elseif mode == "tab" then
    vim.cmd.tabnew()
  end
  local win = vim.api.nvim_get_current_win()
  local ok, buf = pcall(pdf.open, pdfpath, {
    win = win,
    bufhidden = "wipe",
    on_write = function(_, t)
      save(job, t)
    end,
    on_close = function()
      discard(job)
    end,
  })
  if not ok then
    if win ~= prev and vim.api.nvim_win_is_valid(win) then
      pcall(vim.api.nvim_win_close, win, true)
    end
    progress("failed", nil, "failed")
    notify("could not open preview: " .. tostring(buf), vim.log.levels.ERROR)
    return finish(job)
  end
  job.preview = buf
  vim.keymap.set("n", "R", function()
    M.render(job.src)
  end, { buffer = buf, nowait = true, silent = true, desc = "PDF: re-render from markdown" })
  progress("done", 100, "success")
  finish(job)
end

local function print_pdf(job)
  progress("printing", 65)
  profile = profile or (vim.fn.tempname() .. "-chromium")
  local tmp = job.dir .. "/out.tmp.pdf"
  local cmd = {
    browser(), "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--user-data-dir=" .. profile, "--allow-file-access-from-files",
    "--no-pdf-header-footer", "--run-all-compositor-stages-before-draw", "--virtual-time-budget=5000",
    "--generate-pdf-document-outline", "--print-to-pdf=" .. tmp,
  }
  -- chromium refuses to start as root (e.g. proot) unless the sandbox is off.
  if uv.getuid() == 0 then
    table.insert(cmd, 2, "--no-sandbox")
  end
  table.insert(cmd, vim.uri_from_fname(job.dir .. "/index.html"))
  sys(job, cmd, { timeout = 60000 }, function(res)
    if vim.fn.getfsize(tmp) <= 0 then
      return fail(job, "chromium produced no PDF (exit " .. res.code .. ")", res.stderr)
    end
    -- Atomic, so a :w during a re-render still copies the last complete PDF.
    local ok, err = uv.fs_rename(tmp, pdf_path(job))
    if not ok then
      return fail(job, "could not move PDF into place: " .. tostring(err))
    end
    show(job)
  end)
end

local function build_html(job, home)
  progress("rendering html", 30)
  local cfg = vim.json.encode({
    home = home,
    input = job.dir .. "/source.md",
    output = job.dir .. "/index.html",
    base = job.srcdir,
    title = job.stem,
    css = plugin_dir .. "/style.css",
    mermaidCache = vim.fn.stdpath("cache") .. "/md2pdf/mermaid",
    mermaidTheme = M.opts.mermaid_theme,
    paper = M.opts.paper,
  })
  sys(job, { "node", plugin_dir .. "/render.cjs", cfg }, { timeout = 180000 }, function(res)
    if res.code ~= 0 then
      return fail(job, "html rendering failed", res.stderr)
    end
    local warns = {}
    for line in (res.stderr or ""):gmatch("[^\n]+") do
      if line:find("^md2pdf: warn:") then
        warns[#warns + 1] = line
      end
    end
    if #warns > 0 then
      notify(table.concat(warns, "\n"), vim.log.levels.WARN)
    end
    print_pdf(job)
  end)
end

---@param src_buf? integer
function M.render(src_buf)
  src_buf = (src_buf == nil or src_buf == 0) and vim.api.nvim_get_current_buf() or src_buf
  if not vim.api.nvim_buf_is_valid(src_buf) then
    return notify("source buffer is gone", vim.log.levels.WARN)
  end
  if vim.bo[src_buf].filetype ~= "markdown" then
    return notify("not a markdown buffer", vim.log.levels.WARN)
  end
  local job = jobs[src_buf]
  if job and job.running then
    job.pending = true
    return
  end
  if not job then
    local name = vim.api.nvim_buf_get_name(src_buf)
    job = {
      src = src_buf,
      dir = vim.fn.tempname() .. "-md2pdf",
      srcdir = name ~= "" and vim.fn.fnamemodify(name, ":p:h") or vim.fn.getcwd(),
      stem = name ~= "" and vim.fn.fnamemodify(name, ":t:r") or "untitled",
      procs = {},
    }
    vim.fn.mkdir(job.dir, "p")
    jobs[src_buf] = job
  end
  job.running = true

  ensure_deps(job, function(home)
    progress("snapshot", 15)
    -- From the buffer, not the disk: unsaved edits and notebook outputs count.
    -- writefile rather than :write so the notebook's BufWritePost stays quiet.
    vim.fn.writefile(vim.api.nvim_buf_get_lines(src_buf, 0, -1, false), job.dir .. "/source.md")
    build_html(job, home)
  end)
end

local function command()
  local buf = vim.api.nvim_get_current_buf()
  for src, job in pairs(jobs) do
    if job.preview == buf then
      return M.render(src)
    end
  end
  M.render(buf)
end

function M.setup(opts)
  M.opts = vim.tbl_extend("force", M.opts, opts or {})
  vim.api.nvim_create_user_command("Md2Pdf", command, { desc = "Markdown: export to PDF" })

  local function attach(buf)
    if M.opts.keymap and M.opts.keymap ~= "" then
      vim.keymap.set("n", M.opts.keymap, command, { buffer = buf, desc = "Markdown: export to PDF" })
    end
  end
  vim.api.nvim_create_autocmd("FileType", {
    group = vim.api.nvim_create_augroup("Md2Pdf", { clear = true }),
    pattern = "markdown",
    callback = function(ev)
      attach(ev.buf)
    end,
  })
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(buf) and vim.bo[buf].filetype == "markdown" then
      attach(buf)
    end
  end
end

return M
