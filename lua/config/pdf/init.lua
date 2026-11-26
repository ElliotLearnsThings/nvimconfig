local M = {}

-- Own PDF viewer. The kitty graphics protocol is spoken through snacks'
-- terminal module only (detection, cell size, tmux passthrough); placements
-- are drawn here with unicode placeholders from a decoration provider, so a
-- page scrolls with the buffer like text and is always centred in its window.

local uv = vim.uv or vim.loop
local bit = require("bit")

local PLACEHOLDER = vim.fn.nr2char(0x10EEEE)

-- Row/column diacritics from folke/snacks.nvim (lua/snacks/image/placement.lua),
-- the table from the kitty graphics protocol spec.
local DIACRITICS = vim.split(
  "0305,030D,030E,0310,0312,033D,033E,033F,0346,034A,034B,034C,0350,0351,0352,0357,035B,0363,0364,0365,0366,0367,0368,0369,036A,036B,036C,036D,036E,036F,0483,0484,0485,0486,0487,0592,0593,0594,0595,0597,0598,0599,059C,059D,059E,059F,05A0,05A1,05A8,05A9,05AB,05AC,05AF,05C4,0610,0611,0612,0613,0614,0615,0616,0617,0657,0658,0659,065A,065B,065D,065E,06D6,06D7,06D8,06D9,06DA,06DB,06DC,06DF,06E0,06E1,06E2,06E4,06E7,06E8,06EB,06EC,0730,0732,0733,0735,0736,073A,073D,073F,0740,0741,0743,0745,0747,0749,074A,07EB,07EC,07ED,07EE,07EF,07F0,07F1,07F3,0816,0817,0818,0819,081B,081C,081D,081E,081F,0820,0821,0822,0823,0825,0826,0827,0829,082A,082B,082C,082D,0951,0953,0954,0F82,0F83,0F86,0F87,135D,135E,135F,17DD,193A,1A17,1A75,1A76,1A77,1A78,1A79,1A7A,1A7B,1A7C,1B6B,1B6D,1B6E,1B6F,1B70,1B71,1B72,1B73,1CD0,1CD1,1CD2,1CDA,1CDB,1CE0,1DC0,1DC1,1DC3,1DC4,1DC5,1DC6,1DC7,1DC8,1DC9,1DCB,1DCC,1DD1,1DD2,1DD3,1DD4,1DD5,1DD6,1DD7,1DD8,1DD9,1DDA,1DDB,1DDC,1DDD,1DDE,1DDF,1DE0,1DE1,1DE2,1DE3,1DE4,1DE5,1DE6,1DFE,20D0,20D1,20D4,20D5,20D6,20D7,20DB,20DC,20E1,20E7,20E9,20F0,2CEF,2CF0,2CF1,2DE0,2DE1,2DE2,2DE3,2DE4,2DE5,2DE6,2DE7,2DE8,2DE9,2DEA,2DEB,2DEC,2DED,2DEE,2DEF,2DF0,2DF1,2DF2,2DF3,2DF4,2DF5,2DF6,2DF7,2DF8,2DF9,2DFA,2DFB,2DFC,2DFD,2DFE,2DFF,A66F,A67C,A67D,A6F0,A6F1,A8E0,A8E1,A8E2,A8E3,A8E4,A8E5,A8E6,A8E7,A8E8,A8E9,A8EA,A8EB,A8EC,A8ED,A8EE,A8EF,A8F0,A8F1,AAB0,AAB2,AAB3,AAB7,AAB8,AABE,AABF,AAC1,FE20,FE21,FE22,FE23,FE24,FE25,FE26,10A0F,10A38,1D185,1D186,1D187,1D188,1D189,1D1AA,1D1AB,1D1AC,1D1AD,1D242,1D243,1D244",
  ","
)
local MAX = #DIACRITICS
local DIA = setmetatable({}, {
  __index = function(t, k)
    t[k] = vim.fn.nr2char(tonumber(DIACRITICS[k], 16))
    return t[k]
  end,
})

M.opts = { step = 3, zoom_step = 1.2, gap = 1, max_jobs = 2, indicator = true, hide_cursor = true }

local ns = vim.api.nvim_create_namespace("pdfview")
local states = {} ---@type table<integer, table>
local counter = 0
local saved_cursor ---@type string?

-- Same pid hash as snacks, but ids from 0x2000 up so the two counters cannot collide.
local pid = vim.fn.getpid()
local nvim_id = bit.band(bit.bxor(pid, bit.rshift(pid, 5), bit.rshift(pid, 10)), 0x3FF)

local function terminal()
  return require("snacks.image.terminal")
end

local function next_id()
  counter = counter + 1
  return bit.bor(bit.lshift(nvim_id, 14), 0x2000 + counter % 0x2000)
end

local function notify(msg, level)
  vim.notify("pdf: " .. msg, level or vim.log.levels.INFO)
end

---------------------------------------------------------------------------
-- Images
---------------------------------------------------------------------------

local function free_img(st, i)
  local img = st.imgs[i]
  if img then
    terminal().request({ a = "d", d = "I", i = img.id })
    st.imgs[i] = nil
  end
end

local function free_all(st)
  for i in pairs(st.imgs) do
    free_img(st, i)
  end
end

local function define_hl(id)
  vim.api.nvim_set_hl(0, "PdfViewImg" .. id, { fg = id, nocombine = true })
end

-- Transmit the png (by path, so nothing big goes through tmux) and put one
-- virtual placement of it at cols x rows cells.
local function place(st, i, file, cols, rows)
  local T = terminal()
  local img = st.imgs[i]
  local fresh = false
  if not img then
    img = { id = next_id() }
    st.imgs[i] = img
    define_hl(img.id)
  end
  if img.file ~= file then
    T.request({ t = "f", i = img.id, f = 100, data = vim.base64.encode(file) })
    img.file = file
    fresh = true
  end
  if fresh or img.cols ~= cols or img.rows ~= rows then
    T.request({ a = "p", U = 1, i = img.id, p = 1, C = 1, c = cols, r = rows })
    img.cols, img.rows = cols, rows
  end
end

---------------------------------------------------------------------------
-- Layout
---------------------------------------------------------------------------

local function primary(st)
  local cur = vim.api.nvim_get_current_win()
  if vim.api.nvim_win_get_buf(cur) == st.buf then
    return cur
  end
  return vim.fn.win_findbuf(st.buf)[1]
end

local function text_width(win)
  return vim.api.nvim_win_get_width(win) - vim.fn.getwininfo(win)[1].textoff
end

-- Index of the page containing line (the last page starting at or before it).
local function page_at(top, line)
  local lo, hi = 1, #top
  while lo < hi do
    local mid = math.ceil((lo + hi) / 2)
    if top[mid] <= line then
      lo = mid
    else
      hi = mid - 1
    end
  end
  return lo
end

local function max_topline(st, h)
  return math.max(1, st.layout.total - h + 1)
end

local function set_topline(win, t)
  vim.api.nvim_win_call(win, function()
    vim.fn.winrestview({ topline = t, lnum = t, col = 0 })
  end)
end

local function set_total(st, total)
  local buf = st.buf
  local n = vim.api.nvim_buf_line_count(buf)
  if n == total then
    return
  end
  local lines = {}
  for i = 1, total do
    lines[i] = ""
  end
  vim.bo[buf].modifiable = true
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
  vim.bo[buf].modifiable = false
  vim.bo[buf].modified = false
end

local function relayout(st)
  if st.closed or not st.ready then
    return
  end
  local win = primary(st)
  if not win then
    return -- BufWinEnter lays out once the buffer is shown
  end
  local cell = terminal().size()
  local cw, ch = cell.cell_width, cell.cell_height
  local tw = math.max(1, text_width(win))
  local h = math.max(1, vim.api.nvim_win_get_height(win))

  -- Remember what is at the window middle so a zoom or resize keeps it there.
  local anchor
  local old = st.layout
  if old then
    local mid = vim.fn.getwininfo(win)[1].topline + math.floor(h / 2)
    local p = page_at(old.top, mid)
    anchor = { p, math.max(0, math.min(1, (mid - old.top[p]) / old.rows[p])) }
  end

  local pages = st.pages
  local max_pw, max_ph = 0, 0
  for _, pg in ipairs(pages) do
    max_pw = math.max(max_pw, pg.w)
    max_ph = math.max(max_ph, pg.h)
  end
  local s_fit = math.min(tw * cw / pages[1].w, h * ch / pages[1].h)
  local s = s_fit * st.zoom
  -- Cap: page width stays within the window (no horizontal pan) and rows and
  -- columns stay within the diacritic table. Fold the cap back into zoom so
  -- repeated zoom-in at the cap does not accumulate.
  s = math.min(s, tw * cw / max_pw, MAX * ch / max_ph, MAX * cw / max_pw)
  st.zoom = s / s_fit

  local lay = { s = s, cols = {}, rows = {}, top = {}, px = {} }
  local t = 1
  for i, pg in ipairs(pages) do
    lay.cols[i] = math.min(MAX, math.max(1, math.floor(pg.w * s / cw)))
    lay.rows[i] = math.min(MAX, math.max(1, math.floor(pg.h * s / ch + 0.5)))
    lay.px[i] = math.floor(lay.cols[i] * cw + 0.5)
    lay.top[i] = t
    t = t + lay.rows[i] + M.opts.gap
  end
  lay.total = t - M.opts.gap - 1
  st.layout = lay
  st.rowstr = {}
  st.pads = {}
  set_total(st, lay.total)

  if anchor then
    local mid = lay.top[anchor[1]] + anchor[2] * lay.rows[anchor[1]]
    local topline = math.floor(mid - math.floor(h / 2) + 0.5)
    set_topline(win, math.max(1, math.min(topline, max_topline(st, h))))
  end
end

---------------------------------------------------------------------------
-- Rendering
---------------------------------------------------------------------------

local refresh

local function pump(st)
  while not st.closed and vim.tbl_count(st.procs) < M.opts.max_jobs and #st.queue > 0 do
    -- Visible pages first, then in queue order.
    local pick = 1
    for k, job in ipairs(st.queue) do
      if st.visible[job.i] then
        pick = k
        break
      end
    end
    local job = table.remove(st.queue, pick)
    local key = job.i .. ":" .. job.px
    local prefix = ("%s/p%d-w%d.tmp"):format(st.cache, job.i, job.px)
    local final = ("%s/p%d-w%d.png"):format(st.cache, job.i, job.px)
    local cmd = { "pdftoppm", "-png", "-f", job.i, "-l", job.i, "-singlefile", "-scale-to-x", job.px, "-scale-to-y", -1, st.path, prefix }
    local ok, obj = pcall(vim.system, cmd, { text = true }, function(res)
      vim.schedule(function()
        if st.closed then
          return
        end
        st.procs[key] = nil
        if res.code == 0 and uv.fs_rename(prefix .. ".png", final) then
          st.pngs[job.i] = st.pngs[job.i] or {}
          st.pngs[job.i][job.px] = final
          refresh(st)
        else
          st.failed[key] = true
          notify(("rendering page %d failed\n%s"):format(job.i, res.stderr or ""), vim.log.levels.WARN)
        end
        pump(st)
      end)
    end)
    if ok then
      st.procs[key] = obj
    else
      st.failed[key] = true
      notify("pdftoppm: " .. tostring(obj), vim.log.levels.ERROR)
    end
  end
end

refresh = function(st)
  if st.closed or not st.ready or not st.layout then
    return
  end
  local lay = st.layout
  local live = {}
  local any_win = false
  for _, win in ipairs(vim.fn.win_findbuf(st.buf)) do
    any_win = true
    local info = vim.fn.getwininfo(win)[1]
    local h = info.height
    local a, b = info.topline - h, info.botline + h
    for i = 1, #st.pages do
      if lay.top[i] + lay.rows[i] - 1 >= a and lay.top[i] <= b then
        live[i] = true
      end
    end
  end
  if not any_win then
    return
  end
  st.visible = {}
  for _, win in ipairs(vim.fn.win_findbuf(st.buf)) do
    local info = vim.fn.getwininfo(win)[1]
    for i = 1, #st.pages do
      if lay.top[i] + lay.rows[i] - 1 >= info.topline and lay.top[i] <= info.botline then
        st.visible[i] = true
      end
    end
  end

  -- Drop queued work that is no longer wanted.
  local keep = {}
  for _, job in ipairs(st.queue) do
    if live[job.i] and lay.px[job.i] == job.px then
      keep[#keep + 1] = job
    end
  end
  st.queue = keep

  for i in pairs(live) do
    local px = lay.px[i]
    local file = st.pngs[i] and st.pngs[i][px]
    if not file then
      local key = i .. ":" .. px
      if not st.procs[key] and not st.failed[key] then
        local queued = false
        for _, job in ipairs(st.queue) do
          queued = queued or (job.i == i and job.px == px)
        end
        if not queued then
          st.queue[#st.queue + 1] = { i = i, px = px }
        end
      end
      -- Stand-in: a render at another zoom, scaled by the terminal.
      for _, other in pairs(st.pngs[i] or {}) do
        file = other
        break
      end
    end
    if file then
      place(st, i, file, lay.cols[i], lay.rows[i])
    end
  end
  for i in pairs(st.imgs) do
    if not live[i] then
      free_img(st, i)
    end
  end
  pump(st)

  if vim.api.nvim__redraw then
    pcall(vim.api.nvim__redraw, { buf = st.buf, valid = false })
  else
    vim.cmd.redraw()
  end
end

local function schedule_refresh(st)
  if st.refresh_pending then
    return
  end
  st.refresh_pending = true
  vim.schedule(function()
    st.refresh_pending = false
    refresh(st)
  end)
end

---------------------------------------------------------------------------
-- State
---------------------------------------------------------------------------

local function stop_jobs(st)
  for _, p in pairs(st.procs) do
    pcall(p.kill, p, 15)
  end
  st.procs, st.queue, st.failed = {}, {}, {}
end

local function restore_cursor()
  if saved_cursor then
    vim.o.guicursor = saved_cursor
    saved_cursor = nil
  end
end

local function hide_cursor()
  if M.opts.hide_cursor and not saved_cursor then
    saved_cursor = vim.o.guicursor
    vim.o.guicursor = saved_cursor .. ",n-v:block-PdfViewCursor"
  end
end

local function detach(buf)
  local st = states[buf]
  if not st or st.closed then
    return
  end
  st.closed = true
  stop_jobs(st)
  free_all(st)
  states[buf] = nil
  pcall(vim.api.nvim_del_augroup_by_name, "pdfview." .. buf)
  if st.cache then
    vim.fs.rm(st.cache, { recursive = true, force = true })
  end
  restore_cursor()
  if st.on_close then
    pcall(st.on_close, buf)
  end
end

local WIN_OPTS = {
  number = false,
  relativenumber = false,
  cursorline = false,
  cursorcolumn = false,
  list = false,
  spell = false,
  wrap = false,
  foldenable = false,
  signcolumn = "no",
  foldcolumn = "0",
  statuscolumn = "",
  colorcolumn = "",
  scrolloff = 0,
  sidescrolloff = 0,
}

local function apply_win_opts(win)
  for k, v in pairs(WIN_OPTS) do
    pcall(vim.api.nvim_set_option_value, k, v, { win = win, scope = "local" })
  end
end

local function new_cache()
  local dir = vim.fn.tempname() .. "-pdfview"
  vim.fn.mkdir(dir, "p")
  return dir
end

local function set_text(buf, lines)
  vim.bo[buf].modifiable = true
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
  vim.bo[buf].modifiable = false
  vim.bo[buf].modified = false
end

---@param st table
---@param cb fun(err?: string)
local function load_info(st, cb)
  vim.system({ "pdfinfo", "-f", "1", "-l", "100000", st.path }, { text = true }, function(res)
    vim.schedule(function()
      if st.closed then
        return
      end
      if res.code ~= 0 then
        return cb(res.stderr ~= "" and res.stderr or "pdfinfo failed")
      end
      local count, sizes, rots = 0, {}, {}
      for line in (res.stdout or ""):gmatch("[^\n]+") do
        local n = line:match("^Pages:%s+(%d+)")
        if n then
          count = tonumber(n)
        end
        local p, w, h = line:match("^Page%s+(%d+) size:%s+([%d.]+) x ([%d.]+)")
        if p then
          sizes[tonumber(p)] = { w = tonumber(w), h = tonumber(h) }
        end
        local rp, r = line:match("^Page%s+(%d+) rot:%s+(%d+)")
        if rp then
          rots[tonumber(rp)] = tonumber(r)
        end
      end
      local pages = {}
      for i = 1, count do
        local sz = sizes[i]
        if sz then
          if rots[i] == 90 or rots[i] == 270 then
            sz = { w = sz.h, h = sz.w }
          end
          pages[#pages + 1] = sz
        end
      end
      st.pages = pages
      cb()
    end)
  end)
end


local function finish(st)
  if st.closed then
    return
  end
  if #st.pages == 0 then
    st.ready = false
    set_text(st.buf, { "pdf: no pages in " .. st.path })
    return
  end
  st.ready = true
  st.layout = nil
  for _, win in ipairs(vim.fn.win_findbuf(st.buf)) do
    apply_win_opts(win)
  end
  relayout(st)
  refresh(st)
end

local function map(buf, lhs, fn, desc)
  vim.keymap.set("n", lhs, fn, { buffer = buf, nowait = true, silent = true, desc = "PDF: " .. desc })
end

local function with_state(buf, fn)
  return function()
    local st = states[buf]
    if st and st.ready and st.layout then
      fn(st, vim.api.nvim_get_current_win())
    end
  end
end

local function scroll_to(st, win, t)
  local h = vim.api.nvim_win_get_height(win)
  set_topline(win, math.max(1, math.min(t, max_topline(st, h))))
end

local function zoom_by(st, factor)
  st.zoom = math.max(0.1, st.zoom * factor)
  relayout(st)
  refresh(st)
  vim.api.nvim_echo({ { ("pdf: %d%%"):format(math.floor(st.zoom * 100 + 0.5)) } }, false, {})
end

local function set_keymaps(buf)
  map(buf, "j", with_state(buf, function(st, win)
    local t = vim.fn.getwininfo(win)[1].topline
    scroll_to(st, win, t + vim.v.count1 * M.opts.step)
  end), "scroll down")
  map(buf, "k", with_state(buf, function(st, win)
    local t = vim.fn.getwininfo(win)[1].topline
    scroll_to(st, win, t - vim.v.count1 * M.opts.step)
  end), "scroll up")
  map(buf, "<C-j>", with_state(buf, function(st, win)
    local top = vim.fn.getwininfo(win)[1].topline
    local h = vim.api.nvim_win_get_height(win)
    local nxt
    for _, t in ipairs(st.layout.top) do
      if t > top then
        nxt = t
        break
      end
    end
    scroll_to(st, win, (nxt and nxt - top <= h) and nxt or top + h - 2)
  end), "next page / screen down")
  map(buf, "<C-k>", with_state(buf, function(st, win)
    local top = vim.fn.getwininfo(win)[1].topline
    local h = vim.api.nvim_win_get_height(win)
    local prv
    for _, t in ipairs(st.layout.top) do
      if t < top then
        prv = t
      end
    end
    scroll_to(st, win, (prv and top - prv <= h) and prv or top - (h - 2))
  end), "previous page / screen up")
  for _, lhs in ipairs({ "=", "+" }) do
    map(buf, lhs, with_state(buf, function(st)
      zoom_by(st, M.opts.zoom_step ^ vim.v.count1)
    end), "zoom in")
  end
  map(buf, "-", with_state(buf, function(st)
    zoom_by(st, M.opts.zoom_step ^ -vim.v.count1)
  end), "zoom out")
  map(buf, "0", with_state(buf, function(st)
    st.zoom = 1
    relayout(st)
    refresh(st)
    vim.api.nvim_echo({ { "pdf: 100%" } }, false, {})
  end), "zoom to fit page")
  map(buf, "gg", with_state(buf, function(st, win)
    local c = vim.v.count
    scroll_to(st, win, c > 0 and st.layout.top[math.min(c, #st.pages)] or 1)
  end), "first page / page N")
  map(buf, "G", with_state(buf, function(st, win)
    local c = vim.v.count
    scroll_to(st, win, c > 0 and st.layout.top[math.min(c, #st.pages)] or st.layout.total)
  end), "last screen / page N")
  map(buf, "q", function()
    pcall(vim.cmd.bdelete, { bang = true })
  end, "close")
end

local function attach_text_fallback(st)
  local buf = st.buf
  notify("no kitty graphics placeholders, showing text", vim.log.levels.WARN)
  vim.bo[buf].buftype = "nofile"
  vim.system({ "pdftotext", "-layout", "-enc", "UTF-8", st.path, "-" }, { text = true }, function(res)
    vim.schedule(function()
      if st.closed or not vim.api.nvim_buf_is_valid(buf) then
        return
      end
      set_text(buf, vim.split(res.code == 0 and res.stdout or (res.stderr or "pdftotext failed"), "\n", { plain = true }))
    end)
  end)
  map(buf, "q", function()
    pcall(vim.cmd.bdelete, { bang = true })
  end, "close")
end

function M.attach(buf, path)
  detach(buf)
  local st = {
    buf = buf,
    path = path,
    pages = {},
    zoom = 1,
    pngs = {},
    imgs = {},
    queue = {},
    procs = {},
    failed = {},
    visible = {},
    rowstr = {},
    pads = {},
    wtop = {},
  }
  states[buf] = st

  local bo = vim.bo[buf]
  bo.buftype = "acwrite"
  bo.swapfile = false
  bo.undofile = false
  bo.undolevels = -1
  bo.filetype = "pdfview"
  bo.modifiable = false
  bo.modified = false

  local group = vim.api.nvim_create_augroup("pdfview." .. buf, { clear = true })
  local function au(event, cb)
    vim.api.nvim_create_autocmd(event, { group = group, buffer = buf, callback = cb })
  end
  au("BufWriteCmd", function(ev)
    vim.bo[buf].modified = false
    local target = ev.file ~= vim.api.nvim_buf_get_name(buf) and ev.file or nil
    if st.on_write then
      st.on_write(buf, target)
    end
  end)
  au({ "BufWipeout", "BufDelete" }, function()
    detach(buf)
  end)
  au("BufWinEnter", function()
    local win = vim.api.nvim_get_current_win()
    apply_win_opts(win)
    if st.ready then
      relayout(st)
      refresh(st)
    end
  end)
  au("BufWinLeave", function()
    vim.schedule(function()
      if not st.closed and #vim.fn.win_findbuf(buf) == 0 then
        free_all(st)
      end
    end)
  end)
  if M.opts.hide_cursor then
    au({ "BufEnter", "WinEnter" }, hide_cursor)
    au({ "BufLeave", "WinLeave" }, restore_cursor)
    if vim.api.nvim_get_current_buf() == buf then
      hide_cursor()
    end
  end

  terminal().detect(function()
    if st.closed or not vim.api.nvim_buf_is_valid(buf) then
      return
    end
    local env = terminal().env()
    if not env.supported or not env.placeholders or env.remote then
      return attach_text_fallback(st)
    end
    load_info(st, function(err)
      if err then
        set_text(buf, vim.split(err, "\n", { plain = true }))
        return notify(err, vim.log.levels.ERROR)
      end
      st.cache = new_cache()
      set_keymaps(buf)
      finish(st)
    end)
  end)
end

function M.reload(buf)
  local st = states[buf]
  if not st or not st.cache then
    return
  end
  load_info(st, function(err)
    if err then
      return notify(err, vim.log.levels.ERROR)
    end
    stop_jobs(st)
    free_all(st)
    if st.cache then
      vim.fs.rm(st.cache, { recursive = true, force = true })
    end
    st.cache = new_cache()
    st.pngs = {}
    -- Keep zoom and (via the layout anchor) position.
    if #st.pages == 0 then
      st.ready = false
      return set_text(buf, { "pdf: no pages in " .. st.path })
    end
    st.ready = true
    relayout(st)
    refresh(st)
  end)
end

---@param path string
---@param opts? { win?: integer, bufhidden?: string, on_write?: fun(buf: integer, target?: string), on_close?: fun(buf: integer) }
---@return integer buf
function M.open(path, opts)
  opts = opts or {}
  local buf
  vim.api.nvim_win_call(opts.win or 0, function()
    vim.cmd.edit(vim.fn.fnameescape(path))
    buf = vim.api.nvim_get_current_buf()
  end)
  local st = states[buf]
  if st then
    st.on_write = opts.on_write
    st.on_close = opts.on_close
  end
  if opts.bufhidden then
    vim.bo[buf].bufhidden = opts.bufhidden
  end
  return buf
end

---------------------------------------------------------------------------
-- Decoration provider
---------------------------------------------------------------------------

local function row_string(st, rel, cols)
  local key = rel * 1000 + cols
  local s = st.rowstr[key]
  if not s then
    local parts = {}
    local r = DIA[rel + 1]
    for c = 1, cols do
      parts[c] = PLACEHOLDER .. r .. DIA[c]
    end
    s = table.concat(parts)
    st.rowstr[key] = s
  end
  return s
end

-- Left padding that centres a width-cell page, cached per window and page.
local function pad_for(st, win, i, tw, width)
  local p = st.pads[win]
  if not p or p.tw ~= tw then
    p = { tw = tw }
    st.pads[win] = p
  end
  local v = p[i]
  if not v then
    v = math.max(0, math.floor((tw - width) / 2))
    p[i] = v
  end
  return v
end

local function register_provider()
  vim.api.nvim_set_decoration_provider(ns, {
    on_win = function(_, win, buf, top)
      local st = states[buf]
      if not (st and st.ready and st.layout) then
        return false
      end
      st.wtop[win] = top
      st.curtw = st.curtw or {}
      st.curtw[win] = text_width(win)
      return true
    end,
    on_line = function(_, win, buf, row)
      local st = states[buf]
      local lay = st and st.layout
      if not lay then
        return
      end
      local tw = st.curtw[win] or 0
      local line = row + 1

      if M.opts.indicator and row == st.wtop[win] then
        local h = vim.api.nvim_win_get_height(win)
        local p = page_at(lay.top, line + math.floor(h / 2))
        vim.api.nvim_buf_set_extmark(buf, ns, row, 0, {
          ephemeral = true,
          virt_text = { { (" %d/%d  %d%% "):format(p, #st.pages, math.floor(st.zoom * 100 + 0.5)), "Comment" } },
          virt_text_pos = "right_align",
        })
      end

      local i = page_at(lay.top, line)
      local rel = line - lay.top[i]
      if rel >= lay.rows[i] or line < lay.top[1] then
        return -- gap line
      end
      local cols = lay.cols[i]
      local pad = pad_for(st, win, i, tw, cols)
      local img = st.imgs[i]
      if img and img.cols == cols and img.rows == lay.rows[i] then
        vim.api.nvim_buf_set_extmark(buf, ns, row, 0, {
          ephemeral = true,
          virt_text = { { row_string(st, rel, cols), "PdfViewImg" .. img.id } },
          virt_text_pos = "overlay",
          virt_text_win_col = pad,
          hl_mode = "replace",
        })
      elseif rel == math.floor(lay.rows[i] / 2) then
        local text = ("page %d …"):format(i)
        vim.api.nvim_buf_set_extmark(buf, ns, row, 0, {
          ephemeral = true,
          virt_text = { { text, "Comment" } },
          virt_text_pos = "overlay",
          virt_text_win_col = math.max(0, math.floor((tw - vim.fn.strdisplaywidth(text)) / 2)),
        })
      end
    end,
  })
end

---------------------------------------------------------------------------
-- Setup
---------------------------------------------------------------------------

function M.setup(opts)
  M.opts = vim.tbl_extend("force", M.opts, opts or {})
  local group = vim.api.nvim_create_augroup("PdfView", { clear = true })
  vim.api.nvim_set_hl(0, "PdfViewCursor", { blend = 100 })

  vim.api.nvim_create_autocmd("BufReadCmd", {
    group = group,
    pattern = "*.pdf",
    callback = function(ev)
      if states[ev.buf] then
        M.reload(ev.buf)
      else
        M.attach(ev.buf, vim.fn.fnamemodify(ev.match, ":p"))
      end
    end,
  })
  vim.api.nvim_create_autocmd("WinScrolled", {
    group = group,
    callback = function()
      for k in pairs(vim.v.event) do
        if k ~= "all" then
          local win = tonumber(k)
          if win and vim.api.nvim_win_is_valid(win) then
            local st = states[vim.api.nvim_win_get_buf(win)]
            if st then
              schedule_refresh(st)
            end
          end
        end
      end
    end,
  })
  local function relayout_all(bufs)
    -- Scheduled so snacks can reset its cell-size cache first.
    vim.schedule(function()
      for _, st in pairs(bufs or states) do
        relayout(st)
        refresh(st)
      end
    end)
  end
  vim.api.nvim_create_autocmd("WinResized", {
    group = group,
    callback = function()
      local hit = {}
      for _, win in ipairs(vim.v.event.windows or {}) do
        if vim.api.nvim_win_is_valid(win) then
          local st = states[vim.api.nvim_win_get_buf(win)]
          if st then
            hit[st.buf] = st
          end
        end
      end
      relayout_all(hit)
    end,
  })
  vim.api.nvim_create_autocmd("VimResized", {
    group = group,
    callback = function()
      relayout_all()
    end,
  })
  vim.api.nvim_create_autocmd("ColorScheme", {
    group = group,
    callback = function()
      vim.api.nvim_set_hl(0, "PdfViewCursor", { blend = 100 })
      for _, st in pairs(states) do
        for _, img in pairs(st.imgs) do
          define_hl(img.id)
        end
      end
    end,
  })
  vim.api.nvim_create_autocmd("ExitPre", {
    group = group,
    callback = function()
      for _, st in pairs(states) do
        free_all(st)
      end
    end,
  })
  vim.api.nvim_create_autocmd("VimLeavePre", { group = group, callback = restore_cursor })
  register_provider()
end

-- Exposed for headless checks.
M._states = states
M._relayout = relayout
M._row_string = row_string
M._page_at = page_at
M._MAX = function()
  return MAX
end

return M
