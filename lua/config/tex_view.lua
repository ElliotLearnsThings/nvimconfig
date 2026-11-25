-- Compile the current .tex file with tectonic and open the PDF in an external viewer.
--
-- In an X session with zathura, the PDF opens there once and zathura follows later
-- recompiles. In plain Termux (no X), the PDF is copied to shared storage and opened
-- with Termux's `termux-open`, which hands it to an Android PDF viewer; apps there
-- can't read files inside the PRoot rootfs, hence the copy. Elsewhere vim.ui.open.
--
--   :TexView / <leader>lv (tex buffers)   compile and open

local M = {}

local termux_bin = "/data/data/com.termux/files/usr/bin"
local termux_open = termux_bin .. "/termux-open"
local shared_dir = "/sdcard/Documents/nvim-latex"

local function in_termux()
	return vim.uv.fs_stat(termux_open) ~= nil
end

-- zathura reloads a PDF when it changes, so keep one viewer per file and don't
-- reopen it on recompiles. pdf path -> vim.SystemObj
local viewers = {}

---@param pdf string
local function open_pdf(pdf)
	-- In an X session (the i3 desktop, or the laptop) prefer zathura.
	if vim.env.DISPLAY and vim.fn.executable("zathura") == 1 then
		local v = viewers[pdf]
		if v and not v:is_closing() then
			return -- already open; it reloads by itself
		end
		viewers[pdf] = vim.system({ "zathura", pdf }, { detach = true })
		return
	end
	if not in_termux() then
		vim.ui.open(pdf)
		return
	end
	vim.fn.mkdir(shared_dir, "p")
	local dest = shared_dir .. "/" .. vim.fs.basename(pdf)
	local ok, err = vim.uv.fs_copyfile(pdf, dest)
	if not ok then
		vim.notify("TexView: cannot copy PDF to " .. dest .. ": " .. tostring(err), vim.log.levels.ERROR)
		return
	end
	-- termux-open is a Termux (bionic) script, so run it with Termux's own environment
	-- rather than the PRoot one.
	vim.system({ termux_open, "--content-type", "application/pdf", dest }, {
		clear_env = true,
		env = {
			HOME = "/data/data/com.termux/files/home",
			PREFIX = "/data/data/com.termux/files/usr",
			PATH = termux_bin,
		},
	}, function(res)
		if res.code ~= 0 then
			vim.schedule(function()
				vim.notify("TexView: termux-open failed: " .. (res.stderr or ""), vim.log.levels.ERROR)
			end)
		end
	end)
end

function M.view()
	local file = vim.api.nvim_buf_get_name(0)
	if file == "" or not file:match("%.tex$") then
		vim.notify("TexView: not a .tex file", vim.log.levels.WARN)
		return
	end
	if vim.fn.executable("tectonic") == 0 then
		vim.notify("TexView: tectonic not found on PATH", vim.log.levels.ERROR)
		return
	end
	if vim.bo.modified then
		vim.cmd("silent write")
	end

	local dir = vim.fs.dirname(file)
	local pdf = file:gsub("%.tex$", ".pdf")
	vim.notify("TexView: compiling " .. vim.fs.basename(file) .. "…", vim.log.levels.INFO)
	vim.system({ "tectonic", "--keep-logs", "--outdir", dir, file }, { cwd = dir, text = true }, function(res)
		vim.schedule(function()
			if res.code ~= 0 then
				-- Surface tectonic's error lines; the full log is in <name>.log.
				local lines = {}
				for line in ((res.stderr or "") .. (res.stdout or "")):gmatch("[^\n]+") do
					if line:match("^error") or line:match("^!") or line:match("^l%.%d+") then
						table.insert(lines, line)
					end
				end
				vim.notify("TexView: compile failed\n" .. table.concat(lines, "\n"), vim.log.levels.ERROR)
				return
			end
			open_pdf(pdf)
		end)
	end)
end

vim.api.nvim_create_user_command("TexView", M.view, { desc = "Compile with tectonic and open the PDF" })

vim.api.nvim_create_autocmd("FileType", {
	pattern = { "tex", "plaintex" },
	group = vim.api.nvim_create_augroup("TexView", { clear = true }),
	callback = function(ev)
		vim.keymap.set("n", "<leader>lv", M.view, { buffer = ev.buf, desc = "Compile LaTeX and view PDF" })
	end,
})

return M
