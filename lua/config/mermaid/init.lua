local M = {}

---@class MermaidBlock
---@field bufnr integer
---@field content string
---@field start_row integer 0-indexed row of the first content line
---@field end_row integer 0-indexed row after the last content line (exclusive)
---@field fence_start_row integer 0-indexed row of the opening fence
---@field fence_end_row integer 0-indexed row of the closing fence

--- Parse all ```mermaid blocks in a markdown buffer using treesitter.
---@param bufnr? integer defaults to the current buffer
---@return MermaidBlock[]
function M.parse_blocks(bufnr)
  bufnr = (bufnr == nil or bufnr == 0) and vim.api.nvim_get_current_buf() or bufnr

  local ok, parser = pcall(vim.treesitter.get_parser, bufnr, "markdown")
  if not ok or not parser then
    return {}
  end
  parser:parse(true)
  local tree = parser:trees()[1]
  if not tree then
    return {}
  end

  local query = vim.treesitter.query.parse(
    "markdown",
    [[
      (fenced_code_block
        (info_string (language) @lang)
        (code_fence_content) @content) @block
    ]]
  )

  local root = tree:root()
  local blocks = {}

  for _, match in query:iter_matches(root, bufnr, 0, -1) do
    local lang, content, block
    for id, nodes in pairs(match) do
      -- Neovim 0.11+ returns a list of nodes per capture, older versions a single node
      local node = type(nodes) == "table" and nodes[1] or nodes
      local name = query.captures[id]
      if name == "lang" then
        lang = node
      elseif name == "content" then
        content = node
      elseif name == "block" then
        block = node
      end
    end

    if lang and content and block and vim.treesitter.get_node_text(lang, bufnr) == "mermaid" then
      local start_row, _, end_row, _ = content:range()
      local fence_start_row, _, fence_end_row, fence_end_col = block:range()
      -- The block node swallows the newline after the closing fence, so it ends at
      -- column 0 of the *next* row; step back onto the fence itself
      if fence_end_col == 0 and fence_end_row > fence_start_row then
        fence_end_row = fence_end_row - 1
      end
      table.insert(blocks, {
        bufnr = bufnr,
        content = vim.treesitter.get_node_text(content, bufnr),
        start_row = start_row,
        end_row = end_row,
        fence_start_row = fence_start_row,
        fence_end_row = fence_end_row,
      })
    end
  end

  table.sort(blocks, function(a, b)
    return a.start_row < b.start_row
  end)

  return blocks
end

--- Render mermaid blocks to images using mermaid-cli (`mmdc`).
---@param blocks MermaidBlock[]
---@param opts? { format?: "png"|"svg"|"pdf", theme?: string, background?: string, scale?: number, outdir?: string, mmdc?: string, timeout?: integer }
---@return (string|nil)[] images paths of rendered images, one per block (nil where rendering failed)
function M.render(blocks, opts)
  opts = opts or {}
  local mmdc = opts.mmdc or "mmdc"
  if vim.fn.executable(mmdc) == 0 then
    vim.notify("mermaid-cli (" .. mmdc .. ") not found in PATH", vim.log.levels.ERROR)
    return {}
  end

  local format = opts.format or "png"
  local outdir = opts.outdir or vim.fn.tempname()
  vim.fn.mkdir(outdir, "p")

  local images = {}
  for i, block in ipairs(blocks) do
    local input = string.format("%s/block_%d.mmd", outdir, i)
    local output = string.format("%s/block_%d.%s", outdir, i, format)

    local f, open_err = io.open(input, "w")
    if not f then
      vim.notify(string.format("mermaid block %d: cannot write %s: %s", i, input, open_err or ""), vim.log.levels.WARN)
    else
      f:write(block.content)
      f:close()

      local cmd = { mmdc, "-i", input, "-o", output, "-t", opts.theme or "default", "-b", opts.background or "transparent" }
      if opts.scale then
        vim.list_extend(cmd, { "-s", tostring(opts.scale) })
      end

      -- mmdc launches a headless browser; do not let a hung render freeze the editor forever
      local res = vim.system(cmd, { text = true, timeout = opts.timeout or 60000 }):wait()
      if res.code == 0 and vim.uv.fs_stat(output) then
        images[i] = output
      else
        vim.notify(
          string.format("mermaid block %d failed: %s", i, vim.trim(res.stderr or "")),
          vim.log.levels.WARN
        )
      end
    end
  end

  return images
end

---@type "above"|"below"
M.render_location = "below"

local inject_ns = vim.api.nvim_create_namespace("mermaid_images")
local collapse_ns = vim.api.nvim_create_namespace("mermaid_collapse")

--- Default image placement using image.nvim; silently does nothing if it is not installed.
---@param path string
---@param bufnr integer
---@param row integer 0-indexed row the image is anchored to
---@param above boolean
local function place_image(path, bufnr, row, above)
  local ok, image = pcall(require, "image")
  if not ok then
    return
  end
  local win = vim.fn.bufwinid(bufnr)
  if win == -1 then
    return
  end
  local img = image.from_file(path, {
    window = win,
    buffer = bufnr,
    y = above and row or row + 1,
    with_virtual_padding = true,
  })
  if img then
    img:render()
  end
end

--- Inject rendered images above or below their mermaid blocks, based on M.render_location.
---@param blocks MermaidBlock[]
---@param images (string|nil)[] paths returned by M.render, one per block
---@param opts? { height?: integer, place?: fun(path: string, bufnr: integer, row: integer, above: boolean, height: integer) }
function M.inject(blocks, images, opts)
  opts = opts or {}
  local place = opts.place or place_image
  local above = M.render_location == "above"

  local cleared = {}
  for i, block in ipairs(blocks) do
    local bufnr = block.bufnr
    if not cleared[bufnr] then
      vim.api.nvim_buf_clear_namespace(bufnr, inject_ns, 0, -1)
      cleared[bufnr] = true
    end

    local path = images[i]
    if path then
      local row = above and block.fence_start_row or block.fence_end_row
      local height = opts.height or 12

      -- Reserve vertical space for the image
      local pad = {}
      for _ = 1, height do
        table.insert(pad, { { "", "" } })
      end
      vim.api.nvim_buf_set_extmark(bufnr, inject_ns, row, 0, {
        virt_lines = pad,
        virt_lines_above = above,
      })

      place(path, bufnr, row, above, height)
    end
  end
end

--- Conceal the mermaid text of every block the cursor is not currently inside.
--- The fences stay visible so the injected images keep a visible anchor line.
---@param blocks MermaidBlock[]
---@param bufnr? integer defaults to the current buffer
function M.collapse(blocks, bufnr)
  bufnr = (bufnr == nil or bufnr == 0) and vim.api.nvim_get_current_buf() or bufnr
  vim.api.nvim_buf_clear_namespace(bufnr, collapse_ns, 0, -1)

  local win = vim.fn.bufwinid(bufnr)
  if win == -1 then
    return
  end
  vim.wo[win].conceallevel = math.max(vim.wo[win].conceallevel, 1)

  local cursor_row = vim.api.nvim_win_get_cursor(win)[1] - 1

  for _, block in ipairs(blocks) do
    local inside = cursor_row >= block.fence_start_row and cursor_row <= block.fence_end_row
    if not inside and block.end_row > block.start_row then
      vim.api.nvim_buf_set_extmark(bufnr, collapse_ns, block.start_row, 0, {
        end_row = block.end_row,
        end_col = 0,
        conceal_lines = "",
      })
    end
  end
end

--- Keep mermaid text collapsed while the cursor is outside a block, expanding it when entered.
---@param bufnr? integer defaults to the current buffer
function M.auto_collapse(bufnr)
  bufnr = (bufnr == nil or bufnr == 0) and vim.api.nvim_get_current_buf() or bufnr
  local group = vim.api.nvim_create_augroup("MermaidCollapse_" .. bufnr, { clear = true })
  -- Re-parsing on every cursor move is wasteful; only do it when the text changed
  local tick, blocks
  local function refresh()
    local cur = vim.api.nvim_buf_get_changedtick(bufnr)
    if cur ~= tick then
      tick, blocks = cur, M.parse_blocks(bufnr)
    end
    M.collapse(blocks, bufnr)
  end
  vim.api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI", "BufEnter", "TextChanged", "TextChangedI" }, {
    group = group,
    buffer = bufnr,
    callback = refresh,
  })
  refresh()
end

--- Bind a callable to <leader>rm for markdown buffers' mermaid rendering.
---@param fn fun(blocks: MermaidBlock[], bufnr: integer) callable invoked with the parsed mermaid blocks
---@param opts? { mode?: string|string[], buffer?: integer|boolean, desc?: string }
function M.bind(fn, opts)
  opts = opts or {}
  vim.keymap.set(opts.mode or "n", "<leader>rm", function()
    local bufnr = vim.api.nvim_get_current_buf()
    fn(M.parse_blocks(bufnr), bufnr)
  end, {
    buffer = opts.buffer,
    desc = opts.desc or "Mermaid: run",
    silent = true,
  })
end

---@class MermaidConfig
---@field render_location? "above"|"below" where injected images are placed relative to their block
---@field render? { format?: "png"|"svg"|"pdf", theme?: string, background?: string, scale?: number, outdir?: string, mmdc?: string } options forwarded to M.render
---@field inject? { height?: integer, place?: fun(path: string, bufnr: integer, row: integer, above: boolean, height: integer) } options forwarded to M.inject
---@field collapse? boolean conceal mermaid text of blocks the cursor is not inside
---@field keymap? false|{ mode?: string|string[], desc?: string } options forwarded to M.bind, or false to disable the keymap

---@type MermaidConfig
M.defaults = {
  render_location = "below",
  render = {
    format = "png",
    theme = "default",
    background = "transparent",
    mmdc = "mmdc",
  },
  inject = {
    height = 12,
  },
  collapse = true,
  keymap = {
    mode = "n",
    desc = "Mermaid: render blocks",
  },
}

---@type MermaidConfig
M.config = vim.deepcopy(M.defaults)

--- Configure the plugin and attach it to markdown buffers.
---@param opts? MermaidConfig
function M.setup(opts)
  M.config = vim.tbl_deep_extend("force", M.defaults, opts or {})
  local cfg = M.config

  M.render_location = cfg.render_location

  local function run(blocks, bufnr)
    if #blocks == 0 then
      vim.api.nvim_buf_clear_namespace(bufnr, inject_ns, 0, -1)
      vim.notify("No mermaid blocks found in buffer " .. bufnr, vim.log.levels.INFO)
      return
    end
    local images = M.render(blocks, cfg.render)
    M.inject(blocks, images, cfg.inject)
    if cfg.collapse then
      M.collapse(blocks, bufnr)
    end
  end

  local function attach(bufnr)
    if cfg.collapse then
      M.auto_collapse(bufnr)
    end
    if cfg.keymap then
      M.bind(run, vim.tbl_extend("force", cfg.keymap, { buffer = bufnr }))
    end
  end

  local group = vim.api.nvim_create_augroup("MermaidSetup", { clear = true })
  vim.api.nvim_create_autocmd("FileType", {
    group = group,
    pattern = "markdown",
    callback = function(args)
      attach(args.buf)
    end,
  })

  -- Attach to markdown buffers that were opened before setup ran (e.g. lazy loading)
  for _, bufnr in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(bufnr) and vim.bo[bufnr].filetype == "markdown" then
      attach(bufnr)
    end
  end
end

return M
