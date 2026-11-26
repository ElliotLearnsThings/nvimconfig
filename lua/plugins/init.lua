
function lspDefaultConfig ()
	require("mason-lspconfig").setup({
				ensure_installed = { "lua_ls", "basedpyright", "jdtls", "rust_analyzer", "vtsls" }, -- Adjust to your needs
				automatic_installation = true,
			})

			local capabilities = require("cmp_nvim_lsp").default_capabilities() -- Optional: integrate with nvim-cmp

			vim.lsp.config['rust_analyzer'] = {
				capabilities = capabilities,
				filetypes = { "rust" },
				settings = {
					['rust-analyzer'] = {
						cargo = {
							loadOutDirsFromCheck = true,
							allFeatures = true,
							allTargets = true,
							buildScripts = {
								enable = true,
							},
						},
						procMacro = {
							enable = true,
						},
						checkOnSave = true,
						diagnostics = {
							enableExperimental = true,
						},
					}
				},
			}

			vim.lsp.config['tailwindcss'] = {
			 	capabilities = capabilities,
				filetypes = { "typescript", "typescriptreact", "javascript", "javascriptreact" }, -- Add supported file types
			}

			-- Example: Lua language server
			vim.lsp.config['lua_ls'] = {
				capabilities = capabilities,
				settings = {
					Lua = {
						runtime = { version = "LuaJIT" },
						diagnostics = { globals = { "vim" } },
						workspace = { library = vim.api.nvim_get_runtime_file("", true), checkThirdParty = false },
					},
				},
			}

			-- Enable all servers
			vim.lsp.enable(vim.tbl_keys(vim.lsp.config))

end



local function get_api_key()

	local api_key = require("config.api_key")
	-- vim.notify(api_key, vim.log.levels.INFO)
	return api_key
end

API_KEY = get_api_key()

PYTHON_PATH_FINDER = require("config.local_python_config")

return {

	--{"olimorris/codecompanion.nvim"},
	--{"rose-pine/neovim", as="rose-pine"},
	--{
		--"EdenEast/nightfox.nvim"
	--},
	{"ellisonleao/gruvbox.nvim"},
	{
		"nvimtools/none-ls.nvim",
	},
	{ 'nvim-treesitter/nvim-treesitter', branch = 'main', build = ':TSUpdate' },
	'nvim-tree/nvim-web-devicons',
	'akinsho/toggleterm.nvim',

	{
		"lewis6991/gitsigns.nvim",
	},

	--{
		--"zbirenbaum/copilot.lua",
		--cmd = "Copilot",
		--event = "InsertEnter",
	--},
	{
		'Julian/lean.nvim',
		event = { 'BufReadPre *.lean', 'BufNewFile *.lean' },

		dependencies = {
			'nvim-lua/plenary.nvim',

			-- optional dependencies:

			-- a completion engine
			--    hrsh7th/nvim-cmp or Saghen/blink.cmp are popular choices

			-- 'nvim-telescope/telescope.nvim', -- for 2 Lean-specific pickers
			-- 'andymass/vim-matchup',          -- for enhanced % motion behavior
			-- 'andrewradev/switch.vim',        -- for switch support
			-- 'tomtom/tcomment_vim',           -- for commenting
		},

		---@type lean.Config
		opts = { -- see below for full configuration options
			mappings = true,
		}
	},
	{
		'Julian/lean.nvim',
		event = { 'BufReadPre *.lean', 'BufNewFile *.lean' },

		dependencies = {
			-- optional dependencies:

			-- 'nvim-telescope/telescope.nvim', -- for Lean-specific pickers
			-- 'andymass/vim-matchup',          -- for enhanced % motion behavior
			-- 'andrewradev/switch.vim',        -- for switch support
			-- 'tomtom/tcomment_vim',           -- for commenting
		},

		---@type lean.Config
		opts = { -- see the manual for full configuration options
			mappings = true,
		}
	},
	{
			"kawre/leetcode.nvim",
			-- build = ":TSUpdate html", -- if you have `nvim-treesitter` installed
			dependencies = {
					-- include a picker of your choice, see picker section for more details
					"nvim-lua/plenary.nvim",
					"MunifTanjim/nui.nvim",
			},
			opts = {
				---@type string
				arg = "leetcode.nvim",

				---@type lc.lang
				lang = "cpp", -- rust

				cn = { -- leetcode.cn
					enabled = false, ---@type boolean
					translator = true, ---@type boolean
					translate_problems = true, ---@type boolean
				},

				---@type lc.storage
				storage = {
					home = vim.fn.stdpath("data") .. "/leetcode",
					cache = vim.fn.stdpath("cache") .. "/leetcode",
				},

				---@type table<string, boolean>
				plugins = {
					non_standalone = false,
				},

				---@type boolean
				logging = true,

				injector = {}, ---@type table<lc.lang, lc.inject>

				cache = {
					update_interval = 60 * 60 * 24 * 7, ---@type integer 7 days
				},

				editor = {
					reset_previous_code = true, ---@type boolean
					fold_imports = true, ---@type boolean
				},

				console = {
					open_on_runcode = true, ---@type boolean

					dir = "row", ---@type lc.direction

					size = { ---@type lc.size
						width = "90%",
						height = "75%",
					},

					result = {
						size = "60%", ---@type lc.size
					},

					testcase = {
						virt_text = true, ---@type boolean

						size = "40%", ---@type lc.size
					},
				},

				description = {
					position = "left", ---@type lc.position

					width = "40%", ---@type lc.size

					show_stats = true, ---@type boolean
				},

				---@type lc.picker
				picker = { provider = nil },

				hooks = {
					---@type fun()[]
					["enter"] = {},

					---@type fun(question: lc.ui.Question)[]
					["question_enter"] = {},

					---@type fun()[]
					["leave"] = {},
				},

				keys = {
					toggle = { "q" }, ---@type string|string[]
					confirm = { "<CR>" }, ---@type string|string[]

					reset_testcases = "r", ---@type string
					use_testcase = "U", ---@type string
					focus_testcases = "H", ---@type string
					focus_result = "L", ---@type string
				},

				---@type lc.highlights
				theme = {},

				---@type boolean
				image_support = false,
			},
	},
	{
		"rcarriga/nvim-dap-ui",
	},
	{
    "folke/lazydev.nvim",
    ft = "lua", -- only load on lua files
    opts = {
      library = {
        -- See the configuration section for more details
        -- Load luvit types when the `vim.uv` word is found
        { path = "${3rd}/luv/library", words = { "vim%.uv" } },
      },
    },
  },
	{
		"nvim-neotest/nvim-nio",
	},
	{
		"mfussenegger/nvim-dap",
	},
	{
		"tpope/vim-abolish",
	},
	-- {
		-- "m4xshen/hardtime.nvim",
		-- dependencies = { "MunifTanjim/nui.nvim" },
		-- opts = {}
	-- },
	{
		"MunifTanjim/prettier.nvim",
	},
	-- {
		-- "phaazon/hop.nvim",
		-- branch = 'v2',
	-- },
	--{
		--'nvim-lualine/lualine.nvim',
		--dependencies = { 'nvim-tree/nvim-web-devicons' }
	--},
	--{
		--'brenoprata10/nvim-highlight-colors'
	--},

	--{
		--"nvim-tree/nvim-web-devicons",
	--},

	-- In your plugins file
	{
		"kylechui/nvim-surround",
		version = "*", -- Use for stability; omit to use `main` branch for the latest features
		event = "VeryLazy",
		config = function()
			require("nvim-surround").setup({
				-- Configuration is optional, defaults are great
			})
		end,
	},

	{
		"williamboman/mason.nvim",
		build = ":MasonUpdate", -- optional
		config = function()
			require("mason").setup()
		end,
	},
	{
		"williamboman/mason-lspconfig.nvim",
		dependencies = { "williamboman/mason.nvim", "neovim/nvim-lspconfig" },
		config = lspDefaultConfig,
	},
	--{
		--"windwp/nvim-autopairs",
		--event = "InsertEnter",
		--config = function()
			--local autopairs = require("nvim-autopairs")
			--autopairs.setup({
				--check_ts = true, -- Check treesitter for context
				--ts_config = {
					--lua = { "string" }, -- don't add pairs in lua string
					--javascript = { "template_string" },
					--java = false,
				--},
			--})

			---- This is the crucial part for nvim-cmp integration
			--local cmp_autopairs = require("nvim-autopairs.completion.cmp")
			--local cmp = require("cmp")
			--cmp.event:on("confirm_done", cmp_autopairs.on_confirm_done())
		--end,
	--},
	{
		"hrsh7th/nvim-cmp",
  dependencies = {
    -- Snippet Engine & Snippet Sources

		--{
			--"L3MON4D3/LuaSnip",
			-- Friendly snippets
			--"rafamadriz/friendly-snippets",
		--},

    -- Basic Completion Sources
    "hrsh7th/cmp-nvim-lsp",
    "hrsh7th/cmp-buffer",
    "hrsh7th/cmp-path",
    "hrsh7th/cmp-nvim-lua",
    "ray-x/cmp-treesitter",
    "hrsh7th/cmp-calc",
    "hrsh7th/cmp-emoji",
		"onsails/lspkind.nvim",

    -- Specialized Sources
    "folke/lazydev.nvim", -- For "lazydev"
    "lukas-reineke/cmp-rg", -- For "rg"
    "saecki/crates.nvim", -- For "crates"
    "petertriho/cmp-git", -- For "git"
  },
  opts = function(_, opts)
    -- Your existing opts function is fine
    opts.sources = opts.sources or {}
    table.insert(opts.sources, {
      name = "lazydev",
      group_index = 0,
    })
  end,
  config = function()


    local cmp = require("cmp")
		local lspkind = require("lspkind")
    -- Your full cmp.setup() block goes here...
    cmp.setup({
      -- Add snippets capability
      mapping = cmp.mapping.preset.insert({
        ["<C-n>"] = cmp.mapping.select_next_item(),
        ["<C-p>"] = cmp.mapping.select_prev_item(),
        ["<Tab>"] = cmp.mapping.confirm({ select = true }),
        ["<CR>"] = cmp.mapping.confirm({ select = true }), -- I'd recommend adding this too
      }),


			-- Formatting
			formatting = {
				format = lspkind.cmp_format({
					mode = "symbol_text", -- show symbol and text
					maxwidth = 50, -- prevent the popup from showing too wide
					ellipsis_char = "...", -- what to see when text is too long
					-- The function below will be called before any actual modifications from lspkind
					-- so that you can provide more controls on popup customization. (Optional)
					before = function(entry, vim_item)
						return vim_item
					end,
				}),
			},
      -- Your full sources list
      sources = {
        { name = "nvim_lsp", priority = 120, group_index = 1 },
        { name = "nvim_lua", priority = 110, group_index = 1 },

        { name = "lazydev", priority = 100, group_index = 1 },

        { name = "treesitter", max_item_count = 5, priority = 90, group_index = 2 },
        { name = "buffer", max_item_count = 5, priority = 80, group_index = 2 },
        { name = "rg", keyword_length = 4, max_item_count = 5, priority = 70, group_index = 2 },
        {
          name = "crates",
          priority = 100,
          group_index = 3,
          entry_filter = function()
            return vim.fn.filereadable("Cargo.toml") == 1
          end,
        },
        { name = "git", priority = 60, group_index = 3 },
        { name = "dap", priority = 60, group_index = 3 },
        { name = "path", priority = 50, group_index = 4 }, -- Note: Changed "async_path" to "path"
        { name = "calc", priority = 40, group_index = 4 },
        { name = "emoji", priority = 40, group_index = 4 },
      },
    })
  end,
},

	{
		-- master: 0.1.x calls nvim-treesitter's removed `parsers.ft_to_lang`, which
		-- breaks previews now that nvim-treesitter is on its main branch.
		"nvim-telescope/telescope.nvim",
		branch = "master",
		dependencies = { 'nvim-lua/plenary.nvim' }
	},

	{
		'stevearc/oil.nvim',
		---@module 'oil'
		---@type oil.SetupOpts
		opts = {},
		-- Optional dependencies
		dependencies = { { "echasnovski/mini.icons", opts = {} } },
		-- dependencies = { "nvim-tree/nvim-web-devicons" }, -- use if prefer nvim-web-devicons
	},

	{
		"jiaoshijie/undotree",
	},

	{
		"NeogitOrg/neogit",
		dependencies = {
			"nvim-lua/plenary.nvim",         -- required
			"sindrets/diffview.nvim",        -- optional - Diff integration

			"nvim-telescope/telescope.nvim", -- optional
		},
		config = true
	}
}
