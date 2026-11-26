-- Headless entry point for the Obsidian notebook server (obsidian-notebook/server).
-- Runs the notebook on one markdown file exactly as saving it in Neovim does, but
-- never writes the file: the resulting text goes to a JSON file for the server to
-- hand back, so Obsidian stays the only writer of the note.
--
--   nvim -n -i NONE -u NONE --cmd "lua vim.opt.rtp:prepend(<config dir>)" \
--     -l remote.lua <note.md> <result.json> <until_line|-> <timeout_ms>
--
-- until_line (0-based) limits the run to the blocks that end on or before it, in
-- each language, so the line of a block's closing fence runs every block up to and
-- including that one. "-" runs everything.
--
-- result.json: { ok, content, session, data_dir, ran = { python, julia }, messages }
-- or { ok = false, error }. messages are the vim.notify calls of the run.
local M = {}

local DEFAULT_TIMEOUT_MS = 900000

---Number of blocks that end on or before `until_line` (all of them when nil)
---@param blocks { end_row: integer }[]
---@param until_line integer?
function M.stop_at(blocks, until_line)
  if not until_line then
    return #blocks
  end
  local n = 0
  for _, block in ipairs(blocks) do
    if block.end_row <= until_line then
      n = n + 1
    end
  end
  return n
end

---@param path string
---@param until_line integer?
---@param timeout_ms integer?
function M.run(path, until_line, timeout_ms)
  local notebook = require("config.notebook")
  local julia = require("config.notebook.julia")

  local messages = {}
  local notify = vim.notify
  vim.notify = function(msg, level)
    messages[#messages + 1] = { level = level or vim.log.levels.INFO, text = tostring(msg) }
  end

  local ok, result = pcall(function()
    -- The note may be open in Neovim elsewhere: no swap file, and no prompt about one
    vim.o.swapfile = false
    -- BufDelete kills the buffer's julia process (see julia.setup)
    julia.setup(vim.api.nvim_create_augroup("NotebookRemote", { clear = true }))

    vim.cmd("silent edit " .. vim.fn.fnameescape(path))
    local buf = vim.api.nvim_get_current_buf()

    local ran = {
      python = M.stop_at(notebook.get_python_blocks(buf), until_line),
      julia = M.stop_at(notebook.get_julia_blocks(buf), until_line),
    }
    -- run() treats a stop of 0 as 1, so a language with nothing in range is not started
    if ran.python > 0 then
      notebook.run(buf, ran.python)
    end
    if ran.julia > 0 then
      julia.run(buf, ran.julia)
    end

    local timeout = timeout_ms or DEFAULT_TIMEOUT_MS
    local finished = vim.wait(timeout, function()
      return not notebook.is_running(buf) and not julia.is_running(buf)
    end, 50)
    if not finished then
      vim.notify(("notebook: run timed out after %ds"):format(timeout / 1000), vim.log.levels.ERROR)
    end

    local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    local content = table.concat(lines, "\n") .. (vim.bo[buf].eol and "\n" or "")
    local session = notebook.buffer_hash(buf)
    vim.api.nvim_buf_delete(buf, { force = true })
    return {
      ok = true,
      content = content,
      session = session,
      data_dir = vim.fn.stdpath("data"),
      ran = ran,
    }
  end)

  vim.notify = notify
  if not ok then
    return { ok = false, error = tostring(result) }
  end
  result.messages = messages
  return result
end

---@param args string[] note, result file, until line or "-", timeout in ms
function M.main(args)
  local path, out = args[1], args[2]
  if not path or not out then
    io.stderr:write("usage: nvim -l remote.lua <note.md> <result.json> [until_line|-] [timeout_ms]\n")
    os.exit(2)
  end
  local until_line = args[3] and args[3] ~= "-" and tonumber(args[3]) or nil
  local result = M.run(path, until_line, tonumber(args[4] or ""))
  local file = assert(io.open(out, "w"))
  file:write(vim.json.encode(result))
  file:close()
end

-- `nvim -l` runs this file as a script; `require` passes the module name instead
if ... ~= "config.notebook.remote" then
  M.main(_G.arg)
end

return M
