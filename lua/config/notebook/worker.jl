# Long-lived process behind the notebook's julia blocks, one per markdown buffer.
# Packages load once and state carries from block to block in Main.
#
# Protocol, tab-separated lines (driven by julia.lua):
#   pkgs <name>...     -> installing <name> | loading <name> | warn <text>, then done
#   run <dir> <hash>   -> ok | fail <summary>
# A block reads <dir>/<hash>.jl and leaves <hash>.out (stdout), <hash>.log (stderr),
# <hash>-<n>.png (plots) and, on failure, <hash>.err.

module NotebookWorker

import REPL

const PROTO = Ref{IO}()
const BLOCK = Ref(("", ""))
const IMAGES = Ref(0)
const PNG = MIME"image/png"()

function reply(parts...)
    println(PROTO[], join(parts, '\t'))
    flush(PROTO[])
end

first_line(text) = replace(String(first(split(strip(text), '\n'))), '\t' => ' ')

# Stands in for plt.show(): anything that can render as a PNG is saved next to the block
struct Display <: AbstractDisplay end

function save_png(@nospecialize(x))
    dir, hash = BLOCK[]
    buf = IOBuffer()
    show(buf, PNG, x)
    IMAGES[] += 1
    write(joinpath(dir, "$hash-$(IMAGES[]).png"), take!(buf))
    nothing
end

function show_text(@nospecialize(x))
    show(IOContext(stdout, :limit => true), MIME"text/plain"(), x)
    println(stdout)
end

Base.display(::Display, @nospecialize(x)) = showable(PNG, x) ? save_png(x) : show_text(x)
Base.display(::Display, ::MIME"image/png", @nospecialize(x)) = save_png(x)
Base.display(::Display, ::MIME"text/plain", @nospecialize(x)) = show_text(x)
Base.displayable(::Display, ::MIME"image/png") = true
Base.displayable(::Display, ::MIME"text/plain") = true

# Plotting packages push their own (window-opening) display when they load
function claim_display()
    displays = Base.Multimedia.displays
    filter!(d -> !(d isa Display), displays)
    push!(displays, Display())
end

function ensure_pkgs(names)
    for name in String.(names)
        try
            if Base.find_package(name) === nothing
                reply("installing", name)
                @eval import Pkg
                Base.invokelatest(() -> Pkg.add(name; io = stderr))
            end
            # Loading here keeps precompilation out of the block's time limit
            reply("loading", name)
            Base.require(Main, Symbol(name))
        catch e
            reply("warn", name * ": " * first_line(sprint(showerror, e)))
        end
    end
    reply("done")
end

function run_block(dir, hash)
    BLOCK[] = (dir, hash)
    IMAGES[] = 0
    claim_display()
    base = joinpath(dir, hash)
    file = base * ".jl"
    src = read(file, String)
    failure = nothing
    open(base * ".out.tmp", "w") do out
        open(base * ".log", "w") do log
            redirect_stdio(; stdin = devnull, stdout = out, stderr = log) do
                try
                    # softscope: top-level loops may assign globals, as in the REPL
                    value = include_string(REPL.softscope, Main, src, file)
                    # A `using Plots` inside this block may have put its display on top
                    claim_display()
                    if value !== nothing && Base.invokelatest(showable, PNG, value)
                        Base.invokelatest(save_png, value)
                    end
                catch e
                    failure = (e, catch_backtrace())
                end
            end
        end
    end
    if failure === nothing
        mv(base * ".out.tmp", base * ".out"; force = true)
        return reply("ok")
    end
    rm(base * ".out.tmp"; force = true)
    err, bt = failure
    line = 0
    while err isa LoadError
        line = err.line
        err = err.error
    end
    # Frames below the block are this worker's, not the user's
    frames = stacktrace(bt)
    cut = findfirst(f -> f.func === :include_string, frames)
    cut === nothing || resize!(frames, cut - 1)
    text = Base.invokelatest(() -> sprint(io -> showerror(io, err, frames)))
    # The block file's path means nothing to the reader
    text = replace(text, file => "block")
    write(base * ".err", text)
    reply("fail", "line $line: " * first_line(text))
end

function handle(line)
    parts = split(line, '\t')
    if parts[1] == "run"
        run_block(parts[2], parts[3])
    elseif parts[1] == "pkgs"
        ensure_pkgs(parts[2:end])
    end
end

dup_fd(fd) = fdio(Int(reinterpret(Int32, Libc.dup(RawFD(fd)))), true)

function main()
    # Keep private copies of the protocol pipes, so a block that prints or reads
    # outside its redirect cannot corrupt them
    PROTO[] = dup_fd(1)
    commands = dup_fd(0)
    redirect_stdout(stderr)
    redirect_stdin(devnull)
    # exit() inside a block must not lose what the block printed so far
    atexit() do
        try
            flush(stdout)
            flush(stderr)
        catch
        end
    end
    for line in eachline(commands)
        # Latest world: blocks define methods and load packages as they go
        Base.invokelatest(handle, line)
    end
end

end

NotebookWorker.main()
