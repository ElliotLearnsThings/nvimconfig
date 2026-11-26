local M = {}

-- Internal switch: when false, M.run is a no-op (e.g. no auto-run on save)
M.activated = true

function M.toggle()
  M.activated = not M.activated
  vim.notify("notebook: " .. (M.activated and "activated" or "deactivated"), vim.log.levels.INFO)
end

vim.keymap.set("n", "<leader>nt", function()
  M.toggle()
end, { desc = "Notebook: toggle activated" })
local uv = vim.uv or vim.loop

local OPEN = "<!-- notebook-output -->"
local CLOSE = "<!-- /notebook-output -->"
local STATUS_PREFIX = "<!-- notebook-status:"
local OUT_OPEN = "<!-- notebook-stdout -->"
local OUT_CLOSE = "<!-- /notebook-stdout -->"

-- A block that runs longer than this is killed, so one infinite loop cannot wedge the buffer
local BLOCK_TIMEOUT_MS = 120000
-- Longest stdout (in lines) written back into the buffer
local MAX_OUTPUT_LINES = 500

local PACKAGE_ALIASES = {
  cv2 = "opencv-python",
  PIL = "pillow",
  sklearn = "scikit-learn",
  skimage = "scikit-image",
  yaml = "pyyaml",
  bs4 = "beautifulsoup4",
  dateutil = "python-dateutil",
  dotenv = "python-dotenv",
}

local running = {}
local pending = {}
local installed = {}
local stdlib

local function resolve_buf(buf)
  if not buf or buf == 0 then
    return vim.api.nvim_get_current_buf()
  end
  return buf
end

---@param langs table<string, true> info strings to collect, lower case
local function get_blocks(buf, langs)
  buf = resolve_buf(buf)
  local ok, parser = pcall(vim.treesitter.get_parser, buf, "markdown")
  if not ok or not parser then
    return {}
  end
  local tree = parser:parse()[1]
  if not tree then
    return {}
  end
  local root = tree:root()
  local query = vim.treesitter.query.parse("markdown", "(fenced_code_block) @block")
  local blocks = {}
  for _, node in query:iter_captures(root, buf) do
    local lang, content
    for child in node:iter_children() do
      local kind = child:type()
      if kind == "info_string" then
        local lang_node = child:named_child(0) or child
        lang = vim.treesitter.get_node_text(lang_node, buf)
      elseif kind == "code_fence_content" then
        content = vim.treesitter.get_node_text(child, buf)
      end
    end
    lang = lang and lang:lower()
    if content and langs[lang] then
      local _, _, end_row, end_col = node:range()
      if end_col == 0 then
        end_row = end_row - 1
      end
      table.insert(blocks, { code = content, end_row = end_row })
    end
  end
  return blocks
end

function M.get_python_blocks(buf)
  return get_blocks(buf, { python = true, py = true })
end

function M.get_julia_blocks(buf)
  return get_blocks(buf, { julia = true, jl = true })
end

function M.buffer_hash(buf)
  local path = vim.fn.fnamemodify(vim.api.nvim_buf_get_name(resolve_buf(buf)), ":p")
  return vim.fn.sha256(path):sub(1, 12)
end

function M.notebook_dir(buf)
  local dir = vim.fs.joinpath(vim.fn.stdpath("data"), "notebook", "session-" .. M.buffer_hash(buf))
  vim.fn.mkdir(dir, "p")
  return dir
end

function M.uv_init(dir, cb)
  if uv.fs_stat(vim.fs.joinpath(dir, "pyproject.toml")) then
    return cb(true)
  end
  vim.system(
    { "uv", "init", "--bare", "--no-workspace", "--name", "notebook" },
    { cwd = dir, text = true },
    vim.schedule_wrap(function(res)
      cb(res.code == 0, res.stderr)
    end)
  )
end

local function is_stdlib(mod)
  if not stdlib then
    local names = {}
    local ok, res = pcall(function()
      return vim
        .system({ "python3", "-c", "import sys; print('\\n'.join(sys.stdlib_module_names))" }, { text = true })
        :wait()
    end)
    if ok and res.code == 0 then
      for name in res.stdout:gmatch("[^\n]+") do
        names[name] = true
      end
      stdlib = names
    else
      -- Do not cache the failure: without the list every stdlib import would be uv-added
      return false
    end
  end
  return stdlib[mod] == true
end

function M.parse_imports(code)
  local mods = {}
  local function add(name)
    if not name or name == "" or name:sub(1, 1) == "." then
      return
    end
    local top = name:match("^[%w_]+")
    if top then
      mods[#mods + 1] = top
    end
  end
  for raw in code:gmatch("[^\n]+") do
   for line in (raw:gsub("#.*$", "")):gmatch("[^;]+") do
    local from_mod = line:match("^%s*from%s+([%w_%.]+)%s+import")
    if from_mod then
      add(from_mod)
    else
      local rest = line:match("^%s*import%s+(.+)$")
      if rest then
        for part in rest:gmatch("[^,]+") do
          add(part:match("^%s*([%w_%.]+)"))
        end
      end
    end
   end
  end
  return mods
end

function M.collect_packages(blocks)
  local seen, pkgs = {}, {}
  for _, block in ipairs(blocks) do
    for _, mod in ipairs(M.parse_imports(block.code)) do
      local pkg = PACKAGE_ALIASES[mod] or mod
      if not seen[pkg] and not is_stdlib(mod) then
        seen[pkg] = true
        pkgs[#pkgs + 1] = pkg
      end
    end
  end
  return pkgs
end

function M.add_packages(dir, pkgs, cb, on_install)
  local i = 0
  local function step()
    i = i + 1
    local pkg = pkgs[i]
    if not pkg then
      return cb()
    end
    local key = dir .. "\0" .. pkg
    if installed[key] then
      return step()
    end
    if on_install then
      on_install(pkg)
    end
    vim.system(
      { "uv", "add", pkg },
      { cwd = dir, text = true },
      vim.schedule_wrap(function(res)
        if res.code == 0 then
          installed[key] = true
        else
          vim.notify("notebook: uv add " .. pkg .. " failed\n" .. (res.stderr or ""), vim.log.levels.WARN)
        end
        step()
      end)
    )
  end
  step()
end

-- Runs inside the uv project: restores the previous block's namespace, executes
-- one block in __main__, then snapshots the namespace with dill.
local RUNNER = [==[
def _nb_main():
    import importlib, os, sys, types
    import dill

    cur, prev = sys.argv[1], sys.argv[2]
    g = sys.modules["__main__"].__dict__

    if prev != "-" and os.path.exists(prev + ".state"):
        with open(prev + ".state", "rb") as f:
            snap = dill.load(f)
        for name, mod in snap["mods"].items():
            try:
                g[name] = importlib.import_module(mod)
            except Exception:
                pass
        g.update(dill.loads(snap["vars"]))

    path = cur + ".py"
    with open(path) as f:
        src = f.read()

    try:
        exec(compile(src, path, "exec"), g)
    except SystemExit as e:
        if e.code in (None, 0):
            # sys.exit() resets the session: the next block starts empty
            open(cur + ".exit", "w").close()
            return
        raise
    except BaseException:
        # Report from the block's first frame on: the frames above it are this runner's
        import traceback
        etype, value, tb = sys.exc_info()
        while tb is not None and tb.tb_frame.f_code.co_filename != path:
            tb = tb.tb_next
        text = "".join(traceback.format_exception(etype, value, tb))
        sys.stderr.write(text.replace('File "%s", line ' % path, "block line "))
        sys.exit(1)

    good, mods = {}, {}
    for k, v in list(g.items()):
        if k.startswith("__") or k == "_nb_main":
            continue
        if isinstance(v, types.ModuleType):
            mods[k] = v.__name__
            continue
        try:
            dill.dumps(v)
        except Exception:
            continue
        good[k] = v

    # one dump keeps aliasing between variables intact
    tmp = cur + ".state.tmp"
    with open(tmp, "wb") as f:
        dill.dump({"mods": mods, "vars": dill.dumps(good)}, f)
    os.replace(tmp, cur + ".state")


_nb_main()
]==]

function M.write_blocks(dir, session_hash, blocks)
  -- Each hash covers the previous block's hash, so editing a block
  -- invalidates the cached state of every block after it.
  local keep = {}
  local prev = session_hash
  local prev_block_hash = "-"
  for i, block in ipairs(blocks) do
    block.hash = vim.fn.sha256(prev .. ":" .. i .. ":" .. block.code):sub(1, 12)
    block.prev = prev_block_hash
    prev = block.hash
    prev_block_hash = block.hash
    keep[block.hash] = true
  end

  -- Drop files of blocks that no longer exist, keep cached states and images
  for _, file in ipairs(vim.fn.glob(vim.fs.joinpath(dir, "*"), false, true)) do
    local hash = vim.fn.fnamemodify(file, ":t"):match("^(%x%x%x%x%x%x%x%x%x%x%x%x)[%-%.]")
    if hash and not keep[hash] then
      os.remove(file)
    end
  end

  vim.fn.writefile(vim.split(RUNNER, "\n"), vim.fs.joinpath(dir, "_runner.py"))

  for _, block in ipairs(blocks) do
    block.images = {}
    local n = 0
    local code = block.code:gsub("plt%.show%(%s*%)", function()
      n = n + 1
      local name = ("%s-%d.png"):format(block.hash, n)
      table.insert(block.images, vim.fs.joinpath(dir, name))
      return ('plt.savefig("%s"); plt.close()'):format(name)
    end)
    vim.fn.writefile(vim.split(code, "\n"), vim.fs.joinpath(dir, block.hash .. ".py"))
  end
end

local function is_cached(dir, hash)
  return uv.fs_stat(vim.fs.joinpath(dir, hash .. ".state")) ~= nil
    or uv.fs_stat(vim.fs.joinpath(dir, hash .. ".exit")) ~= nil
end

-- Last non-empty line of a message, made safe to embed in an HTML comment
local function summarize(text)
  local last = ""
  for line in (text or ""):gmatch("[^\n]+") do
    if line:match("%S") then
      last = vim.trim(line)
    end
  end
  last = last:gsub("%-%->", "--&gt;"):gsub("%-%-", "- -")
  if #last > 100 then
    last = last:sub(1, 97) .. "..."
  end
  return last
end

---@param on_status fun(i: integer, text: string)
local function run_blocks(dir, blocks, on_status, cb)
  local i = 0
  local function abort(from, text)
    on_status(from, "failed: " .. text)
    for j = from + 1, #blocks do
      on_status(j, ("skipped (block %d failed)"):format(from))
    end
    cb()
  end
  local function step()
    i = i + 1
    local block = blocks[i]
    if not block then
      return cb()
    end
    if is_cached(dir, block.hash) then
      on_status(i, "ok (cached)")
      return step()
    end
    on_status(i, "running...")
    local started = uv.hrtime()
    local ok, err = pcall(
      vim.system,
      { "uv", "run", "--quiet", "--with", "dill", "_runner.py", block.hash, block.prev },
      { cwd = dir, text = true, timeout = BLOCK_TIMEOUT_MS, env = { MPLBACKEND = "Agg" } },
      vim.schedule_wrap(function(res)
        if res.code ~= 0 then
          local why = res.signal ~= 0 and ("timed out after %ds"):format(BLOCK_TIMEOUT_MS / 1000) or (res.stderr or "")
          vim.notify(("notebook: block %d failed\n%s"):format(i, why), vim.log.levels.ERROR)
          -- later blocks depend on this state, so stop the chain here
          return abort(i, summarize(why))
        end
        -- Persist stdout so a cached block still shows its output on later runs
        vim.fn.writefile(vim.split(res.stdout or "", "\n", { plain = true }), vim.fs.joinpath(dir, block.hash .. ".out"))
        on_status(i, ("ok (%.1fs)"):format((uv.hrtime() - started) / 1e9))
        step()
      end)
    )
    if not ok then
      vim.notify("notebook: could not start uv\n" .. tostring(err), vim.log.levels.ERROR)
      abort(i, "could not start uv")
    end
  end
  step()
end

local function load_outputs(dir, blocks)
  for _, block in ipairs(blocks) do
    local path = vim.fs.joinpath(dir, block.hash .. ".out")
    block.output = uv.fs_stat(path) and table.concat(vim.fn.readfile(path), "\n") or nil
  end
end

-- The buffer may have been edited while blocks ran; only inject if it still matches.
-- `get` is the block getter of the language the results belong to.
local function buffer_matches(buf, results, what, get)
  if not vim.api.nvim_buf_is_valid(buf) then
    return nil
  end
  local current = get(buf)
  local same = #current == #results
  for i = 1, same and #current or 0 do
    same = same and current[i].code == results[i].code
  end
  if not same then
    vim.notify("notebook: buffer changed while running, skipping " .. what .. " injection", vim.log.levels.WARN)
    return nil
  end
  return current
end

-- Row of the line after the status comment, if the block has one right below it
local function skip_status(buf, row)
  local line = vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1]
  if line and vim.startswith(line, STATUS_PREFIX) then
    return row + 1
  end
  return row
end

local function inject_images(buf, results, get)
  local current = buffer_matches(buf, results, "image", get or M.get_python_blocks)
  if not current then
    return
  end
  for i = #current, 1, -1 do
    local start = skip_status(buf, math.min(current[i].end_row + 1, vim.api.nvim_buf_line_count(buf)))
    local stop = start
    local first = vim.api.nvim_buf_get_lines(buf, start, start + 1, false)[1]
    if first == OPEN then
      local rest = vim.api.nvim_buf_get_lines(buf, start, -1, false)
      for j, line in ipairs(rest) do
        if line == CLOSE then
          stop = start + j
          break
        end
      end
    end
    local new = {}
    for _, img in ipairs(results[i].images or {}) do
      if uv.fs_stat(img) then
        new[#new + 1] = "![](" .. img .. ")"
      end
    end
    if #new > 0 then
      table.insert(new, 1, OPEN)
      table.insert(new, CLOSE)
    end
    vim.api.nvim_buf_set_lines(buf, start, stop, false, new)
  end
end

-- Expects results[i].output to hold the stdout of block i (nil or empty = no block)
local function inject_program_output(buf, results, get)
  local current = buffer_matches(buf, results, "output", get or M.get_python_blocks)
  if not current then
    return
  end
  for i = #current, 1, -1 do
    local start = skip_status(buf, math.min(current[i].end_row + 1, vim.api.nvim_buf_line_count(buf)))

    -- Skip the image block, the output block goes right after it
    local first = vim.api.nvim_buf_get_lines(buf, start, start + 1, false)[1]
    if first == OPEN then
      local rest = vim.api.nvim_buf_get_lines(buf, start, -1, false)
      for j, line in ipairs(rest) do
        if line == CLOSE then
          start = start + j
          break
        end
      end
    end

    -- Replace an existing output block, if any
    local stop = start
    first = vim.api.nvim_buf_get_lines(buf, start, start + 1, false)[1]
    if first == OUT_OPEN then
      local rest = vim.api.nvim_buf_get_lines(buf, start, -1, false)
      for j, line in ipairs(rest) do
        if line == OUT_CLOSE then
          stop = start + j
          break
        end
      end
    end

    local new = {}
    local output = vim.trim(results[i].output or "")
    if output ~= "" then
      local lines = vim.split(output, "\n", { plain = true })
      if #lines > MAX_OUTPUT_LINES then
        lines = vim.list_slice(lines, 1, MAX_OUTPUT_LINES)
        lines[#lines + 1] = "... (output truncated)"
      end
      -- Use a fence longer than any backtick run in the output so it cannot close early
      local longest = 2
      for run in output:gmatch("`+") do
        longest = math.max(longest, #run)
      end
      local fence = string.rep("`", longest + 1)
      new = { OUT_OPEN, "![answer]", fence .. "text" }
      vim.list_extend(new, lines)
      vim.list_extend(new, { fence, OUT_CLOSE })
    end
    vim.api.nvim_buf_set_lines(buf, start, stop, false, new)
  end
end

-- Write one status comment under each block. statuses[i] = text sets it, false removes
-- it, nil leaves block i alone. Silently does nothing if the buffer no longer matches.
local function set_status(buf, blocks, statuses, get)
  if not vim.api.nvim_buf_is_valid(buf) then
    return
  end
  local current = (get or M.get_python_blocks)(buf)
  if #current ~= #blocks then
    return
  end
  for i = 1, #current do
    if current[i].code ~= blocks[i].code then
      return
    end
  end
  local was_modified = vim.bo[buf].modified
  for i = #current, 1, -1 do
    local text = statuses[i]
    if text ~= nil then
      local row = math.min(current[i].end_row + 1, vim.api.nvim_buf_line_count(buf))
      local stop = skip_status(buf, row)
      local new = text and { STATUS_PREFIX .. " " .. text .. " -->" } or {}
      vim.api.nvim_buf_set_lines(buf, row, stop, false, new)
    end
  end
  if not was_modified then
    vim.bo[buf].modified = false
  end
end

-- Shared with the other language handlers (see julia.lua)
M.util = {
  resolve_buf = resolve_buf,
  summarize = summarize,
  load_outputs = load_outputs,
  inject_images = inject_images,
  inject_program_output = inject_program_output,
  set_status = set_status,
}

---@param buf integer
---@param stop_at integer
function M.run(buf, stop_at)
  if not M.activated then
    return
  end
  buf = resolve_buf(buf)
  if running[buf] then
    -- A save landed mid-run: run again once this one finishes instead of dropping it
    pending[buf] = { stop_at = stop_at }
    return
  end
  if vim.api.nvim_buf_get_name(buf) == "" then
    return
  end
  if vim.fn.executable("uv") == 0 then
    vim.notify("notebook: `uv` not found in PATH", vim.log.levels.ERROR)
    return
  end
  local blocks = M.get_python_blocks(buf)
  if #blocks == 0 then
    return
  end
  running[buf] = true

  local statuses = {}
  local function on_status(i, text)
    statuses[i] = text
    set_status(buf, blocks, statuses)
  end
  local last = math.max(1, math.min((stop_at or #blocks), #blocks))
  for i = 1, last do
    statuses[i] = "setting up environment..."
  end
  set_status(buf, blocks, statuses)

  local function finish()
    running[buf] = nil
    local again = pending[buf]
    pending[buf] = nil
    if again and vim.api.nvim_buf_is_valid(buf) then
      M.run(buf, again.stop_at)
    end
  end
  -- An error anywhere in the async chain must not leave the buffer stuck as "running"
  local function guard(fn)
    return function(...)
      local ok, err = pcall(fn, ...)
      if not ok then
        vim.notify("notebook: " .. tostring(err), vim.log.levels.ERROR)
        for i = 1, last do
          if not (statuses[i] or ""):match("^ok") and not (statuses[i] or ""):match("^failed") then
            statuses[i] = "failed: " .. summarize(tostring(err))
          end
        end
        set_status(buf, blocks, statuses)
        finish()
      end
    end
  end

  local session = M.buffer_hash(buf)
  local dir = M.notebook_dir(buf)
  M.uv_init(dir, guard(function(ok, err)
    if not ok then
      vim.notify("notebook: uv init failed\n" .. (err or ""), vim.log.levels.ERROR)
      for i = 1, last do
        statuses[i] = "failed: uv init: " .. summarize(err)
      end
      set_status(buf, blocks, statuses)
      return finish()
    end
    M.write_blocks(dir, session, blocks)
    local to_run = vim.list_slice(blocks, 1, last)
    local pkgs = M.collect_packages(to_run)
    M.add_packages(dir, pkgs, guard(function()
      for i = 1, last do
        statuses[i] = "queued"
      end
      run_blocks(dir, to_run, on_status, guard(function()
        load_outputs(dir, blocks)
        -- Injecting edits the buffer; do not leave a freshly saved buffer marked modified
        local was_modified = vim.bo[buf].modified
        inject_images(buf, blocks)
        inject_program_output(buf, blocks)
        if vim.api.nvim_buf_is_valid(buf) and not was_modified then
          vim.bo[buf].modified = false
        end
        finish()
      end))
    end), function(pkg)
      for i = 1, last do
        statuses[i] = "setting up environment: installing " .. summarize(pkg) .. "..."
      end
      set_status(buf, blocks, statuses)
    end)
  end))
end

-- True while a run (or the rerun queued behind it) is in flight for `buf`
function M.is_running(buf)
  return running[resolve_buf(buf)] ~= nil
end

function M.setup()
  local group = vim.api.nvim_create_augroup("NotebookMarkdown", { clear = true })
  vim.api.nvim_create_autocmd("BufWritePost", {
    group = group,
    pattern = { "*.md", "*.markdown" },
    callback = function(args)
      M.run(args.buf)
      require("config.notebook.julia").run(args.buf)
    end,
  })
  require("config.notebook.julia").setup(group)
end

return M

