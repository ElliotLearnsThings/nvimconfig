-- Julia blocks for the markdown notebook. Same buffer contract as the python
-- handler in init.lua (status comment, plots, stdout under each block), but no
-- per-session project: every buffer talks to one long-lived julia process
-- (worker.jl), so packages load once and state simply stays in memory.
--
-- Everything lives in stdpath("data")/notebook_julia: the directory itself is the
-- julia project that missing packages are added to (the default environment stays
-- on the load path, so what is installed there works as is), and each buffer gets
-- a session-<hash> directory for its block files, outputs and images.
local M = {}

local uv = vim.uv or vim.loop
local plugin_dir = vim.fs.dirname(debug.getinfo(1, "S").source:sub(2))

local NOT_PACKAGES = { Main = true, Base = true, Core = true }
-- More generous than python's limit: the first call into a package compiles it,
-- which alone can take a minute (HomotopyContinuation's first solve: ~50s)
local BLOCK_TIMEOUT_MS = 300000

local running = {}
local pending = {}
---@type table<integer, table> buf -> worker
local workers = {}

M.block_timeout_ms = BLOCK_TIMEOUT_MS

function M.root()
  return vim.fs.joinpath(vim.fn.stdpath("data"), "notebook_julia")
end

function M.session_dir(buf)
  local dir = vim.fs.joinpath(M.root(), "session-" .. require("config.notebook").buffer_hash(buf))
  vim.fn.mkdir(dir, "p")
  return dir
end

-- Top-level package names from `using A, B.C` / `import A: x` / `import A as B`
function M.parse_imports(code)
  local mods = {}
  for raw in code:gmatch("[^\n]+") do
    for stmt in (raw:gsub("#.*$", "")):gmatch("[^;]+") do
      local rest = stmt:match("^%s*using%s+(.+)$") or stmt:match("^%s*import%s+(.+)$")
      if rest then
        for part in rest:gsub(":.*$", ""):gmatch("[^,]+") do
          -- a leading dot is a module defined in the notebook itself
          local name = part:match("^%s*([%a_][%w_]*)")
          if name and not NOT_PACKAGES[name] then
            mods[#mods + 1] = name
          end
        end
      end
    end
  end
  return mods
end

local function collect_packages(blocks, from, to)
  local seen, pkgs = {}, {}
  for i = from, to do
    for _, name in ipairs(M.parse_imports(blocks[i].code)) do
      if not seen[name] then
        seen[name] = true
        pkgs[#pkgs + 1] = name
      end
    end
  end
  return pkgs
end

local function write_blocks(dir, session_hash, blocks)
  -- Each hash covers the previous block's hash, so editing a block
  -- invalidates the cached output of every block after it.
  local keep = {}
  local prev = session_hash
  for i, block in ipairs(blocks) do
    block.hash = vim.fn.sha256(prev .. ":" .. i .. ":" .. block.code):sub(1, 12)
    prev = block.hash
    keep[block.hash] = true
  end
  for _, file in ipairs(vim.fn.glob(vim.fs.joinpath(dir, "*"), false, true)) do
    local hash = vim.fn.fnamemodify(file, ":t"):match("^(%x%x%x%x%x%x%x%x%x%x%x%x)[%-%.]")
    if hash and not keep[hash] then
      os.remove(file)
    end
  end
  for _, block in ipairs(blocks) do
    vim.fn.writefile(vim.split(block.code, "\n"), vim.fs.joinpath(dir, block.hash .. ".jl"))
  end
end

local function exists(dir, hash, suffix)
  return uv.fs_stat(vim.fs.joinpath(dir, hash .. suffix)) ~= nil
end

local function block_images(dir, hash)
  local images = vim.fn.glob(vim.fs.joinpath(dir, hash .. "-*.png"), false, true)
  local function index(path)
    return tonumber(path:match("%-(%d+)%.png$")) or 0
  end
  table.sort(images, function(a, b)
    return index(a) < index(b)
  end)
  return images
end

local function kill(worker)
  if worker and not worker.dead then
    worker.proc:kill(9)
  end
end

local function spawn(buf, dir)
  local worker = { done = {}, partial = "", stderr = "" }
  local function on_stdout(_, data)
    if not data then
      return
    end
    worker.partial = worker.partial .. data
    while true do
      local nl = worker.partial:find("\n", 1, true)
      if not nl then
        break
      end
      local line = worker.partial:sub(1, nl - 1)
      worker.partial = worker.partial:sub(nl + 1)
      vim.schedule(function()
        if worker.on_line then
          worker.on_line(vim.split(line, "\t", { plain = true }))
        end
      end)
    end
  end
  local ok, proc = pcall(vim.system, {
    "julia",
    "--startup-file=no",
    "--color=no",
    "--threads=auto",
    "--project=" .. M.root(),
    vim.fs.joinpath(plugin_dir, "worker.jl"),
  }, {
    cwd = dir,
    text = true,
    stdin = true,
    -- GR (Plots' default backend) must not open a window
    env = { GKSwstype = "100" },
    stdout = on_stdout,
    stderr = function(_, data)
      if data then
        worker.stderr = (worker.stderr .. data):sub(-4000)
      end
    end,
  }, vim.schedule_wrap(function(res)
    worker.dead = true
    if workers[buf] == worker then
      workers[buf] = nil
    end
    local on_exit = worker.on_exit
    worker.on_line, worker.on_exit = nil, nil
    if on_exit then
      on_exit(res)
    end
  end))
  if not ok then
    return nil, proc
  end
  worker.proc = proc
  workers[buf] = worker
  return worker
end

-- One request at a time: on_line gets each reply line (split on tabs), on_exit
-- fires instead if the process dies before the request is released.
local function request(worker, fields, on_line, on_exit)
  worker.on_line, worker.on_exit = on_line, on_exit
  worker.proc:write(table.concat(fields, "\t") .. "\n")
end

local function release(worker)
  worker.on_line, worker.on_exit = nil, nil
end

---@param buf integer
---@param stop_at integer?
function M.run(buf, stop_at)
  local notebook = require("config.notebook")
  local util = notebook.util
  if not notebook.activated then
    return
  end
  buf = util.resolve_buf(buf)
  if running[buf] then
    -- A save landed mid-run: run again once this one finishes instead of dropping it
    pending[buf] = { stop_at = stop_at }
    return
  end
  if vim.api.nvim_buf_get_name(buf) == "" then
    return
  end
  local get = notebook.get_julia_blocks
  local blocks = get(buf)
  if #blocks == 0 then
    return
  end
  if vim.fn.executable("julia") == 0 then
    vim.notify("notebook: `julia` not found in PATH", vim.log.levels.ERROR)
    return
  end
  running[buf] = true

  local statuses = {}
  local last = math.max(1, math.min((stop_at or #blocks), #blocks))
  local function show()
    util.set_status(buf, blocks, statuses, get)
  end
  local function on_status(i, text)
    statuses[i] = text
    show()
  end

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
            statuses[i] = "failed: " .. util.summarize(tostring(err))
          end
        end
        show()
        finish()
      end
    end
  end

  guard(function()
    local dir = M.session_dir(buf)
    write_blocks(dir, notebook.buffer_hash(buf), blocks)

    local function done()
      util.load_outputs(dir, blocks)
      for _, block in ipairs(blocks) do
        block.images = block_images(dir, block.hash)
      end
      if vim.api.nvim_buf_is_valid(buf) then
        -- Injecting edits the buffer; do not leave a freshly saved buffer marked modified
        local was_modified = vim.bo[buf].modified
        util.inject_images(buf, blocks, get)
        util.inject_program_output(buf, blocks, get)
        if not was_modified then
          vim.bo[buf].modified = false
        end
      end
      finish()
    end
    local function abort(from, text)
      statuses[from] = "failed: " .. text
      for j = from + 1, last do
        statuses[j] = ("skipped (block %d failed)"):format(from)
      end
      show()
      done()
    end

    -- A block with a stored output is done; hashes chain, so everything from the
    -- first one without is stale.
    local first
    for i = 1, last do
      if not exists(dir, blocks[i].hash, ".out") then
        first = i
        break
      end
    end
    if not first then
      for i = 1, last do
        statuses[i] = "ok (cached)"
      end
      show()
      return done()
    end

    -- `have`: how many leading blocks the live process has already run. The rest
    -- up to `first` is replayed to rebuild the state (e.g. after restarting nvim).
    local worker = workers[buf]
    local have = 0
    while worker and have < first - 1 and worker.done[have + 1] == blocks[have + 1].hash do
      have = have + 1
    end
    -- ...except that nothing before a block that called exit() matters
    for i = first - 1, have + 1, -1 do
      if exists(dir, blocks[i].hash, ".exit") then
        kill(worker)
        worker, have = nil, i
        break
      end
    end

    -- `stands_for`: the blocks a fresh (empty) process is equivalent to having run
    local function ensure_worker(stands_for)
      if worker and not worker.dead then
        return true
      end
      local err
      worker, err = spawn(buf, dir)
      if not worker then
        vim.notify("notebook: could not start julia\n" .. tostring(err), vim.log.levels.ERROR)
        return false
      end
      for i = 1, stands_for do
        worker.done[i] = blocks[i].hash
      end
      return true
    end

    for i = 1, last do
      statuses[i] = i <= have and "ok (cached)" or "setting up environment..."
    end
    show()

    local i = have
    local step
    step = guard(function()
      i = i + 1
      local block = blocks[i]
      if i > last then
        return done()
      end
      if not ensure_worker(i - 1) then
        return abort(i, "could not start julia")
      end
      local current = worker
      on_status(i, "running...")
      for _, image in ipairs(block_images(dir, block.hash)) do
        os.remove(image)
      end
      os.remove(vim.fs.joinpath(dir, block.hash .. ".exit"))
      -- The block runs in place, so from here the state no longer matches the old chain
      for n = #current.done, i, -1 do
        current.done[n] = nil
      end

      local started = uv.hrtime()
      local timed_out = false
      -- Killed past the limit, so one infinite loop cannot wedge the buffer
      local timer = vim.defer_fn(function()
        timed_out = true
        kill(current)
      end, M.block_timeout_ms)
      local function settle()
        if not timer:is_closing() then
          timer:close()
        end
        release(current)
      end
      local function ok_status()
        return ("ok (%.1fs)"):format((uv.hrtime() - started) / 1e9)
      end

      request(
        current,
        { "run", dir, block.hash },
        guard(function(fields)
          if fields[1] == "ok" then
            settle()
            current.done[i] = block.hash
            on_status(i, ok_status())
            step()
          elseif fields[1] == "fail" then
            settle()
            local path = vim.fs.joinpath(dir, block.hash .. ".err")
            local why = uv.fs_stat(path) and table.concat(vim.fn.readfile(path), "\n") or (fields[2] or "")
            vim.notify(("notebook: julia block %d failed\n%s"):format(i, why), vim.log.levels.ERROR)
            -- later blocks depend on this state, so stop the chain here
            abort(i, util.summarize(fields[2] or "error"))
          end
        end),
        guard(function(res)
          settle()
          worker = nil
          if timed_out then
            local why = ("timed out after %ds"):format(M.block_timeout_ms / 1000)
            vim.notify(("notebook: julia block %d %s"):format(i, why), vim.log.levels.ERROR)
            return abort(i, why)
          end
          if res.code ~= 0 or res.signal ~= 0 then
            vim.notify(("notebook: julia died in block %d\n%s"):format(i, current.stderr), vim.log.levels.ERROR)
            return abort(i, "julia exited: " .. util.summarize(current.stderr))
          end
          -- exit() resets the session: the next block starts in a fresh process
          local out = vim.fs.joinpath(dir, block.hash .. ".out")
          if not uv.fs_rename(out .. ".tmp", out) then
            vim.fn.writefile({}, out)
          end
          vim.fn.writefile({}, vim.fs.joinpath(dir, block.hash .. ".exit"))
          on_status(i, ok_status())
          step()
        end)
      )
    end)

    local pkgs = collect_packages(blocks, have + 1, last)
    local function queue()
      for n = have + 1, last do
        statuses[n] = "queued"
      end
      step()
    end
    if #pkgs == 0 then
      return queue()
    end
    if not ensure_worker(have) then
      return abort(have + 1, "could not start julia")
    end
    local current = worker
    request(
      current,
      vim.list_extend({ "pkgs" }, pkgs),
      guard(function(fields)
        if fields[1] == "installing" or fields[1] == "loading" then
          for n = have + 1, last do
            statuses[n] = ("setting up environment: %s %s..."):format(fields[1], util.summarize(fields[2]))
          end
          show()
        elseif fields[1] == "warn" then
          vim.notify("notebook: julia package " .. (fields[2] or ""), vim.log.levels.WARN)
        elseif fields[1] == "done" then
          release(current)
          queue()
        end
      end),
      guard(function()
        worker = nil
        vim.notify("notebook: julia died during setup\n" .. current.stderr, vim.log.levels.ERROR)
        abort(have + 1, "julia exited: " .. util.summarize(current.stderr))
      end)
    )
  end)()
end

-- True while a run (or the rerun queued behind it) is in flight for `buf`
function M.is_running(buf)
  return running[require("config.notebook").util.resolve_buf(buf)] ~= nil
end

-- Throw the process and every stored output away, then run the buffer from the top
function M.restart(buf)
  buf = require("config.notebook").util.resolve_buf(buf)
  if vim.api.nvim_buf_get_name(buf) == "" then
    return
  end
  kill(workers[buf])
  workers[buf] = nil
  for _, file in ipairs(vim.fn.glob(vim.fs.joinpath(M.session_dir(buf), "*.out"), false, true)) do
    os.remove(file)
  end
  M.run(buf)
end

function M.setup(group)
  vim.api.nvim_create_autocmd({ "BufDelete", "BufWipeout" }, {
    group = group,
    callback = function(args)
      kill(workers[args.buf])
    end,
  })
  vim.api.nvim_create_autocmd("VimLeavePre", {
    group = group,
    callback = function()
      for _, worker in pairs(workers) do
        kill(worker)
      end
    end,
  })
  vim.api.nvim_create_user_command("NotebookJuliaRestart", function()
    M.restart(0)
  end, { desc = "Notebook: restart the julia process and rerun every block" })
end

return M
