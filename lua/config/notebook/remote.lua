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
-- A block that fails also gets an error block, after what the notebook writes
-- under it, holding the error and the stack from the block's own frames down:
--   <!-- notebook-error -->  ```text ... ```  <!-- /notebook-error -->
-- Every run first clears the error blocks of the blocks it covers.
--
-- result.json: { ok, content, session, data_dir, ran = { python, julia }, messages }
-- or { ok = false, error }. messages are the vim.notify calls of the run.
local M = {}

local DEFAULT_TIMEOUT_MS = 900000

-- What the notebook writes under a block (see init.lua); an error block goes last
local STATUS_PREFIX = "<!-- notebook-status:"
local SECTIONS = {
  { "<!-- notebook-output -->", "<!-- /notebook-output -->" },
  { "<!-- notebook-stdout -->", "<!-- /notebook-stdout -->" },
}
M.ERROR_OPEN = "<!-- notebook-error -->"
M.ERROR_CLOSE = "<!-- /notebook-error -->"
-- Longest error (in lines) written into the note
local MAX_ERROR_LINES = 200

-- How init.lua and julia.lua report a failed block: language, index, detail
local FAILURES = {
  { "python", "^notebook: block (%d+) failed\n(.*)$" },
  { "julia", "^notebook: julia block (%d+) failed\n(.*)$" },
  { "julia", "^notebook: julia block (%d+) (timed out after %d+s)$" },
  { "julia", "^notebook: julia died in block (%d+)\n(.*)$" },
}

---@return string? lang, integer? index, string? detail
function M.parse_failure(text)
  for _, failure in ipairs(FAILURES) do
    local index, detail = text:match(failure[2])
    if index then
      return failure[1], tonumber(index), detail
    end
  end
end

---First line past what the notebook wrote under the block ending on end_row
---(0-based rows; lines as nvim_buf_get_lines returns them)
function M.cell_end(lines, end_row)
  local row = end_row + 1
  if lines[row + 1] and vim.startswith(lines[row + 1], STATUS_PREFIX) then
    row = row + 1
  end
  for _, section in ipairs(SECTIONS) do
    if lines[row + 1] == section[1] then
      for r = row + 1, #lines - 1 do
        if lines[r + 1] == section[2] then
          row = r + 1
          break
        end
      end
    end
  end
  return row
end

---Rows [from, to) of the error block under the block ending on end_row, if any
local function error_block(lines, end_row)
  local from = M.cell_end(lines, end_row)
  if lines[from + 1] ~= M.ERROR_OPEN then
    return nil
  end
  for r = from + 1, #lines - 1 do
    if lines[r + 1] == M.ERROR_CLOSE then
      return from, r + 1
    end
  end
end

function M.error_lines(text)
  local lines = vim.split(vim.trim(text), "\n", { plain = true })
  if #lines > MAX_ERROR_LINES then
    lines = vim.list_slice(lines, #lines - MAX_ERROR_LINES + 1, #lines)
    table.insert(lines, 1, "... (start of the error cut)")
  end
  -- A fence longer than any backtick run in the error, so it cannot close early
  local longest = 2
  for _, line in ipairs(lines) do
    for run in line:gmatch("`+") do
      longest = math.max(longest, #run)
    end
  end
  local fence = string.rep("`", longest + 1)
  local out = { M.ERROR_OPEN, fence .. "text" }
  vim.list_extend(out, lines)
  vim.list_extend(out, { fence, M.ERROR_CLOSE })
  return out
end

---Remove the error blocks of the blocks about to run: the run decides anew
---@param stops table<string, integer> language -> blocks in range
---@param get table<string, fun(buf: integer): { end_row: integer }[]>
local function clear_errors(buf, stops, get)
  local rows = {}
  for lang, stop in pairs(stops) do
    for i, block in ipairs(get[lang](buf)) do
      if i <= stop then
        rows[#rows + 1] = block.end_row
      end
    end
  end
  table.sort(rows, function(a, b)
    return a > b
  end)
  for _, end_row in ipairs(rows) do
    local from, to = error_block(vim.api.nvim_buf_get_lines(buf, 0, -1, false), end_row)
    if from then
      vim.api.nvim_buf_set_lines(buf, from, to, false, {})
    end
  end
end

---Write an error block under each block that failed, after the notebook is done
local function insert_errors(buf, messages, get)
  local inserts = {}
  for _, message in ipairs(messages) do
    local lang, index, detail = M.parse_failure(message.text)
    local block = lang and get[lang](buf)[index]
    if block and detail and vim.trim(detail) ~= "" then
      inserts[#inserts + 1] = { end_row = block.end_row, lines = M.error_lines(detail) }
    end
  end
  table.sort(inserts, function(a, b)
    return a.end_row > b.end_row
  end)
  for _, insert in ipairs(inserts) do
    local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    local row = M.cell_end(lines, insert.end_row)
    vim.api.nvim_buf_set_lines(buf, row, row, false, insert.lines)
  end
end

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

    local get = { python = notebook.get_python_blocks, julia = notebook.get_julia_blocks }
    local ran = {
      python = M.stop_at(get.python(buf), until_line),
      julia = M.stop_at(get.julia(buf), until_line),
    }
    clear_errors(buf, ran, get)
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
    insert_errors(buf, messages, get)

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
