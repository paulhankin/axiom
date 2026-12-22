# The `axiom` command

Every command of the compiler, its flags, the environment variables it reads, where it
keeps its cache, and its exit codes. The stable interfaces for tools are in the
specification: diagnostics as JSON (spec §16.2), the test report (§17.2), canonical
formatting (§16.5) and the documentation of `axiom doc` (§16.10). This page describes the compiler as it is; the spec says what is
promised.

```
axiom build   <file.ax | package dir> [options] -o <out>
axiom check   <file.ax | package dir> [options]
axiom build   <file.c>... [options] [-o <out>]     (C sources: docs/c.md)
axiom check   <file.c>... [options]
axiom test    <file.ax | package dir> [options] [--filter=<text>] [--timeout=<ms>] [--show-output] [--no-run=<file>]
axiom profile <file.ax | package dir> [options] [--rate=<hz>] [--folded=<path>] [-- <program args>]
axiom fmt     <file.ax | dir>... [--check] [--stdout]
axiom new     <name> [--format=agent-json]
axiom doc     <std | lib | module[.item] | pkg:<name>[/<module>][.item] | file.ax[.item] | dir> [--search=<text>]
axiom audit   [<file.ax> | <package dir>] [--all] [--target=<t>] [--format=human|agent-json]
axiom lsp     [--target=<t>] [--std=<dir>]
axiom cache   [path | size | clean]
axiom version
axiom update  [<version> | latest | head]
```

With no arguments, `axiom` prints a summary of this page and exits with status 2.

## Commands

### `axiom build`

Compiles a program. The input is a `.ax` file, a package directory (one with an
`axiom.toml`, whose entry module is built), nothing, meaning the package in the current
directory, or one or more `.c` files, which are C translation units of one program
(see [C sources](#c-sources)). The output (`-o`) is an executable for native targets, a
`.wasm` module for WebAssembly, or an object or text file with `--emit`. Without `-o` a
package builds to a file named after the package. Modules are compiled separately and
cached by default at `-O0` and `-O1` (spec §16.7; `--units`).

### `axiom check`

Parses and type-checks the program, generating no code. Tests are checked too (spec
§17.1). The same diagnostics as `build`; the language server runs this on every edit.

### `axiom test`

Builds the program's `test` blocks and runs them, each in its own process or
WebAssembly instance, in parallel (spec §17.2). Given a package directory, every module
under its `src/` is loaded, so tests in modules the entry module does not import still
run; dependencies' tests do not.

| Flag | |
|---|---|
| `--filter=<text>` | Run only the tests whose name contains `text`. |
| `--timeout=<ms>` | Fail a test that runs longer (default 10000; 30000 with the sanitizer). |
| `--sanitize=address\|none` | `address`, the default: build the tests with the address sanitizer (spec §16.8), so a use after free fails its test with `T0012` and a leak with `leak`. `none` builds without it. The default applies to Axiom programs on every target; for a C program or one with C units, the tests are built without it. |
| `--show-output` | Print what each test wrote under its result line. Without it, only a failing test's output is shown. |
| `--no-run=<file>` | Build the test binary into `<file>` (and, for Windows, its PDB) without running it: for a target this machine cannot run. |

WebAssembly tests need [Node.js](https://nodejs.org) on the `PATH`; `--target=native`
needs nothing else.

### `axiom profile`

Builds the program and runs its `main` under the sampling profiler, then reports the
hottest functions and call sites (spec §16.6). Arguments after `--` go to the program;
its standard input is the profiler's.

| Flag | |
|---|---|
| `--rate=<hz>` | Samples per second (default 999). |
| `--folded=<path>` | Write folded stacks (one line per stack and its count), the format flame graph tools read. |

### `axiom fmt`

Rewrites files in the canonical layout and tidies their imports (spec §16.5). It takes
files and directories (searched for `.ax` files).

| Flag | |
|---|---|
| `--check` | Change nothing; print the files that are not canonical and exit 1 if there are any. |
| `--stdout` | Print the formatted text of one file instead of rewriting it. |

### `axiom new <name>`

Creates a package: a directory `name/` with an `axiom.toml` and a `src/lib.ax` that has
a test (spec §4.6). `--format=agent-json` reports the files created as JSON.

### `axiom audit`

Checks a program and lists what the checks can't vouch for: each operation that needs
`unsafe` (spec §12.9), in every module the program imports, directly or not. It takes the
input `axiom check` does (a `.ax` file, a package directory, or nothing for the package in
the current directory), and builds nothing.

- Operations are grouped by package. `std` and `lib` are counted, and listed only with
  `--all`; the modules of a program outside packages are `(program)`.
- An operation outside `unsafe` is marked `(unmarked)`.
- C sources of the program are counted, not read.
- What a module declares for one target only is seen when `--target` names that target.
- `--format=agent-json` prints one object (schema `axiom-audit/1`): `packages`, each with
  `name`, `marked`, `unmarked`, `unsafe_functions` (those it declares) and `sites` (`null`
  when not listed), and `c_sources`. A site has `file`, `line`, `col`, `kind` (`builtin`,
  `extern`, `move`, `thread`, `uninit` or `unsafe-fn`), `name`, `function` (the one it is in) and `unsafe`.

The exit status is 0 when the program checks, whatever the report says.

### `axiom doc`

Prints signatures and documentation, for a reader such as an agent that needs the
signature of `str.split` without reading `std/str.ax` (spec §16.10). It parses and does
not check, so it answers in milliseconds, and also for a module that does not compile.

| Command | |
|---|---|
| `axiom doc std` | The standard library's modules, one a line: the name and the first sentence of its summary. Modules under an `internal/` directory, which a program cannot import, and part files are not listed. `axiom doc lib` lists the libraries' (`lib/`, spec §4.1), and `lib/<module>[.<item>]` works as `std/` does below. |
| `axiom doc std/str` | A module: its summary, then its public items, one a line: the signature and the first sentence of the documentation as a comment. A type's public methods follow it, indented. |
| `axiom doc std/str.split` | An item: its signature, its whole documentation, the errors it can return (a named error set expanded into its names, with the sets it includes), and where it is declared. |
| `axiom doc std/collections/vec.Vec` | A type: its public fields and variants with their comments, its documentation, its public methods. `std/collections/vec.Vec.push` is one method. |
| `axiom doc pkg:<name>[/<module>][.<item>]` | A module of the package in the current directory, or of one of its dependencies (as `import "pkg:..."` names it). |
| `axiom doc <file.ax>[.<item>]`, `axiom doc <dir>` | A module by its file; the modules under a directory (`std/os/` is the directory, `std/os` the module), or a package directory's entry module. |
| `axiom doc --search=<text> [<root>]` | The public items and methods under `root` (the standard library by default; a module, a directory or a package, as above) whose name contains `text` (ignoring ASCII case), then those whose documentation does: one a line, the item's full name, its signature and its first sentence. |

An item's documentation is its `///` lines; a field's or a variant's, those or the
comment after it on its line. A module's summary is its file's first comment block (the
`//` lines at its start, without rule lines of `=` or `-` and without a leading
`std/x.ax - `). `--format=agent-json` gives the same as one JSON object of the schema
`axiom-doc/1`. An item that is not found is `E0202`, with the module's similar names in the message, and
a module that is not found `E0211` (exit status 1). `--target` is accepted and changes
nothing.

### `axiom lsp`

The language server, over standard input and output ([`docs/editors.md`](editors.md)).
`--target` and `--std` apply to every check it runs.

### `axiom cache`

The cache of compiled modules (spec §16.7): `path` (the default) prints its directory,
`size` prints the directory, the number of objects, their size and the limit, and
`clean` removes it.

### `axiom version`

Prints `axiom <version>`.

### `axiom update`

Replaces the toolchain it belongs to with another version: `0.N.M` (or `v0.N.M`), the
`latest` release, or `head` (in any case: `HEAD`), the head of `main` on GitHub.
[`docs/install.md`](install.md#updating) has the details:

- An install from a release archive updates to a release (the latest by default),
  downloaded with `curl`, checked against the release's `SHA256SUMS`, unpacked with
  `tar` and swapped in place of the old one. It cannot update to `head`, which is not
  a release (`E9001`).
- A source checkout (the compiler at `cmd/axiom/build/axiom` of a git clone) moves to
  the version's tag, or to the head of `main` (the default), and rebuilds the compiler.

A failure is `E9008`, and leaves the old toolchain in place.

## Options

Options take the form `--name=value`; they may come before or after the input. Every
command accepts `--format`, `--std` and `--target`.

### Target and processor

| Option | |
|---|---|
| `--target=<t>` | `wasm32` (the default), `wasm64`, `x86_64`, `aarch64` (both Linux), `aarch64-macos`, `x86_64-windows`, `x86_64-macos`, `aarch64-windows`, or `native`: this machine, with its processor's extensions. `x86_64-macos` (Intel Macs) and `aarch64-windows` (Windows on ARM64) build, and their executables are checked structurally, but they have not yet been run on real systems. |
| `--cpu=<name>` | A processor preset for the extensions to use (`x86-64-v3`, `neoverse-n1`, …; spec §13.4). |
| `--features=+ext,-ext` | Enable or disable extensions one by one (`+avx512bw`). |

A program built for a plain `x86_64` or `aarch64` target runs on any processor of that
architecture; `native` and `--cpu` tune it to one and it traps at start on a processor
that lacks the extensions it was built with.

### Code generation

| Option | |
|---|---|
| `-O0` … `-O3` | Optimization level (default `-O0`). |
| `--overflow=trap\|wrap\|report` | Integer overflow mode (spec §7.6; default `trap`, and `wrap` for a C program, which takes no other). `report` wraps, and the first time an operation overflows at a source location the program writes `file:line:col: integer overflow (T0002), wrapped: <code>` to its standard error, or appends it to the file `AXIOM_OVERFLOW_LOG` names. On WebAssembly it uses the host functions `ax_write`, `ax_open` and `ax_getenv` (import module `axiom`), which the node host provides and another embedder must (also for `wasm32-freestanding`). |
| `--stack-traces=on\|off` | Record call sites for crash traces and profiles (default on; spec §16.4). |
| `--sanitize=address\|none` | Check heap accesses: use after free, double free, overflows, leaks (spec §16.8). Default `none`, but for `axiom test` (see there). |
| `--coverage=afl\|none` | Native Linux targets: edge coverage counters for a coverage-guided fuzzer, and its fork server (spec §16.9; default `none`). |
| `-g`, `--debug-info=full\|lines\|none` | DWARF 5 debug information for debuggers and other tools (`-g` is `full`; default `none` at every optimization level: stack traces need none, and without it nothing is added). `lines`: a compile unit per object with a subprogram per function, line tables (C's `#line` followed; code inlined keeps its own lines), call frame information (`.debug_frame`) for every instruction; `full` adds the types, each function's result, parameters and locals in their lexical blocks, and the static objects and globals, for C and Axiom (locations at `-O0`, where every variable stays in its frame slot; at `-O1` and above, location lists that follow each variable through its assignments, and frame slots for the variables left in memory: never a wrong one, the others are "optimized out"). Axiom's types: integers, floats, bool, pointers, arrays, slices (a structure of `ptr` and `len`), structures, enumerations, unions (a tag and a DWARF variant part), error unions (`error`, `value`), function types; functions named `module.function` (an exported one by its own name), the units' language C11's (0x1d: debuggers evaluate Axiom's names, structures, slices and arithmetic under it, and one that knows no other code shows no variables otherwise; the producer, `axiom <version>`, names Axiom), or with `--debug-language=axiom` Axiom's own code of DWARF's user range (0x8a78). The instructions are the same with and without it: an object's code and relocations are identical, while in an executable the frame table's line rows (for crash traces) move the data after them, and with it the addresses instructions hold. ELF targets: in the executable or object; macOS: in `<out>.dSYM`; WebAssembly: `.debug_*` custom sections (code-section offsets); Windows: the PDB (`--pdb`) has the line tables either way, and with `full` the types and variables in CodeView form. See [debugging](c.md#debugging). |
| `--debug-macros=on\|off` | With `-g`: C's macros in the debug information (`.debug_macro`; default `on`). |
| `--debug-language=c\|axiom` | With `-g`: an Axiom program's units marked as C11 (`c`, the default), which debuggers read, or with Axiom's own language code (`axiom`). |
| `--release` | Accepted for compatibility; changes nothing. |
| `--units=module\|program` | Compile modules separately and cache them, or the program as one unit (default: `module` at `-O0`/`-O1`, `program` at `-O2`/`-O3`). |
| `--verbose` | Report the modules compiled and taken from the cache, and evictions. |

### Output

| Option | |
|---|---|
| `-o <out>` | The output file. |
| `--emit=exe\|obj\|lib\|shared\|ir` | An executable (or `.wasm` module), one object file (ELF, Mach-O or COFF: the target's format), a static library of it (and of the objects among the inputs), a shared library of C units (an ELF `.so`, a Mach-O `.dylib` or a DLL: [`docs/c.md`](c.md), "Shared libraries"), or the compiler's IR as text. `--emit=asm` is an error: there is no assembly output (use `--emit=obj` and a disassembler, or `--emit=ir`). |
| `--pic` | Code for a shared library made by another linker: on Linux, thread-locals use the initial-exec model (`--emit=shared` implies it; the rest of the code is position-independent already). |
| `--emit-header=<file.h>` | Also write a C header for the program's `export`ed functions (spec §14.5). |
| `--format=human\|agent-json` | Diagnostics as text on stderr, or as one JSON object on stdout (spec §16.2). |
| `--warn=W0320` | Also warn of each public item, and public method of a public type, that has no `///` comment, in the modules whose tests would run: the input module and its package's modules, or outside a package those not in the standard library (spec §16.3). Off by default. |
| `--allow-unmarked` | Allow raw-pointer builtins, C functions and uninitialized memory for pointers outside `unsafe`, which is otherwise an error (`E0712`, spec §12.9): for a program written before `unsafe`, while it is changed over. An `unsafe fn` still needs it. It also turns off the checks that follow pointers through calls (`E0710`, §12.2) and makes `E0711` (§12.1) a warning, `W0711`. |
| `--warn=W0712` | With `--allow-unmarked`, warn of what it allows. Off by default. |
| `--no-warn=W0711` | Turn off `W0711`, which is on by default: `E0711` (a local slice or pointer used after the memory it points into was freed or may have moved, spec §12.1) where it is a warning, in the modules of `std` and `lib` and with `--allow-unmarked`. |
| `--no-warn=W0714` | Turn off `W0714`, which is on by default: a value that owns memory or a handle and that some path of the function does not release (spec §5.9). |
| `--no-warn=W0715` | Turn off `W0715`, which is on by default: a mutable global, an HTTP handler's context, or what a pointer given to a thread reaches, that threads use at the same time without the same lock (spec §12.8.2). For a global or context that can hold a pointer it is the error `E0715`, which this leaves on. |

### C sources

Options for `axiom build` and `axiom check` with C sources (`.c`, and assembly sources
`.s` and `.S`), which are compiled by the compiler's own C front end
([`docs/c.md`](c.md), "C options"). They are errors with Axiom inputs. The C front end,
and with it `axiom cc`, is an experiment: tested on every change, but a release of the
language does not wait on it (`docs/c.md`). Its headers, C library and runtime are
`lib/c/` beside the standard library.

| Option | |
|---|---|
| `--c-std=<std>` | `c89` (`c90`), `c95`, `c99`, `c11`, `c17` (`c18`) or `c23`, the `iso9899:` names of those, or a GNU dialect `gnu89` (`gnu90`), `gnu99`, `gnu11`, `gnu17` (`gnu18`), `gnu23`; default `c17`. |
| `--c-char=signed\|unsigned` | Whether plain `char` is signed (default: the target's C ABI). |
| `--c-int=16\|32\|64` | The width of `int` (default 32). |
| `--c-long=32\|64` | The width of `long` (default: the target's C ABI; at least `--c-int`). |
| `--c-long-double=64\|80\|128` | The format of `long double` (default: the target's C ABI): `80` on x86-64 Linux and macOS only, `128` there, on AArch64 Linux and WebAssembly. |
| `-D<name>[=<value>]`, `-U<name>` | Define or undefine a macro (`-D name` and `-U name` too). |
| `-A<pred>=<answer>`, `-A<pred>(<answer>)`, `-A-<pred>[=<answer>]`, `-A-` | A GNU dialect's assertion (`#assert`), or its removal; an error under an ISO standard. |
| `-I<dir>` | An include directory (`-I dir` too). `-D`, `-U`, `-A` and `-I` apply in the order given. |
| `--c-asm-dialect=att\|intel` | The syntax of x86-64 asm statements, file-scope asm and assembly sources (default `att`). |
| `--c-fenv-access` | Every function as under `#pragma STDC FENV_ACCESS ON`. |
| `--c-keep-null-checks` | Keep the tests against null of pointers that `nonnull`, `returns_nonnull` or `[static n]` say are not null. |
| `--c-warn-format=0\|1\|2` | The checks of format strings: none, the clear errors (the default), or also what is suspect. |
| `--c-warn-unknown-pragmas` | An unknown `#pragma` is the warning `C4111`. |
| `--c-freestanding` | A freestanding program: no C library is linked, and only the freestanding headers are found. |
| `--c-lib=axiom\|system` | The program's C library: the compiler's (the default) or the system's, whose headers are then the hosted headers (native targets). |
| `--c-system-include=<dir>` | With `--c-lib=system`: a directory of the system's headers (required for macOS and Windows targets). |
| `--emit=c-pp\|c-tokens\|c-ast` | The preprocessed text, the tokens, or the syntax tree, of one source. |

The summary `axiom` prints with no arguments lists most of these; `--c-freestanding`,
`--c-lib`, `--c-system-include`, `--c-warn-format`, `--c-warn-unknown-pragmas` and `-A`
are accepted though it does not show them.

With C sources, `--emit=obj` and `--emit=ir` of units that define no `main` give their
code alone. `--overflow`, `--sanitize`, `--coverage`, `--units` and `--emit-header` are
errors, except that an Axiom program with C units (`axiom build main.ax x.c`) takes
`--overflow` and `--emit-header`. `axiom build main.ax x.c...` builds an Axiom program
with C translation units, `axiom build main.c... x.ax...` a C program with Axiom modules,
into one program (docs/c.md, "C and Axiom in one program"); a package's manifest names
its C sources with `c-sources = "dir"`.

### Linking

| Option | |
|---|---|
| `--link=<file>` | Link a C source, object, archive, shared library or `.ax` module into the program (an object or library may also be given as an input: `x.o`, `libx.a`, `libx.so`). A C source is compiled first: for Linux by the system's C compiler (`cc`, or the cross compiler for the target), for macOS and Windows by this compiler, for WebAssembly by `clang`. The compiler's own linkers link the objects and libraries, on every target ([`docs/c.md`](c.md), "Objects and libraries"). |
| `-l<lib>`, `-L<dir>` | A library to link and a directory to search before the system's: on Linux `lib<lib>.so`, else `lib<lib>.a`; on macOS `lib<lib>.a`, else `lib<lib>.dylib`, else bound by name; on Windows `<lib>.lib`, `lib<lib>.a`, `lib<lib>.dll.a` or `<lib>.dll` in the `-L` directories. |
| `-I<dir>` | An include directory, for C sources given with `--link` and for the C front end's inputs. |
| `--function-sections`, `--data-sections` | Native targets: each function, each datum in a section of its own ([`docs/c.md`](c.md), "Code in sections"); always so for the modules of `--units=module`. |
| `--gc-sections`, `--no-gc-sections` | Native targets: the compiler's linkers leave out the sections of the linked objects and archives that nothing refers to (default: with `--units=module` they leave them out, the code of modules the program does not use and the copies of generic functions that another module's copy won over; otherwise they keep them). |
| `--soname=<name>`, `--rpath=<dir>`, `--version-script=<file>`, `--allow-undefined`, `--export-dynamic` | Linux (ELF), the compiler's linker: a shared library's `DT_SONAME` (default its file's name); a directory the dynamic linker looks in for the libraries the output needs (`DT_RUNPATH`, repeatable); a version script chooses what a shared library exports (its `global:` and `local:` patterns) and their versions (its named nodes: [`docs/c.md`](c.md), "Shared libraries"); a shared library's references that no input defines are left to the dynamic linker instead of an error; an executable with the system's C library exports all its definitions (and keeps them all), for the libraries it loads (`dlopen`) to call. `axiom cc` gives them for `-Wl,` ([`docs/c.md`](c.md), "The cc command"). |

Programs for native targets are linked by the compiler's own linkers, with the objects
and libraries they are given; one that uses no shared library (on Linux, none of the
system's C library either) is a static executable. A WebAssembly program whose
`extern "C"` blocks name libraries is linked by `wasm-ld`.

### Platforms

| Option | |
|---|---|
| `--subsystem=console\|windows` | Windows: a console program (default) or a GUI one. |
| `--pdb=on\|off` | Windows: debug symbols in `<out>.pdb` (default on). |
| `--icon=<file.ico>` | Windows: the program's icon. |
| `--macos-tls=fast\|platform` | macOS thread-locals: `fast` (the default) is the runtime's per-thread block, found through a TSD slot, about five instructions an access, as Axiom programs have run on Macs; `platform` is the platform's thread-local variables (descriptors in `__thread_vars` whose thunk the platform's dynamic linker provides), which interoperate with the platform's objects and libraries and which every thread has, but which have **never been executed** (built and checked only), assume what the thunk preserves (arm64: all but x0, x16, x17, lr and the flags; x86-64: all but rax, rdi and the flags), cost about 14 instructions and a call an access, and cannot be unwound past a frameless function while the thunk runs. `--emit=obj`, `lib` and `shared` imply `platform`; code of one scheme reaching the other's variable is a link error. The default may change once `platform` has run on a Mac ([`docs/c.md`](c.md), "Atomics and threads"). |
| `--unwind-tables=on\|off` | Linux: call frame information (`.eh_frame`) for every function the compiler makes and for the linker's stubs, which the platform's unwinder walks by (default `on`). With `off` there is none (and no `.eh_frame_hdr`, unless objects of the platform's compilers bring FDEs): the program is smaller (about 9% for one that prints a line, 2% for the compiler), and its own stack traces are the same (they walk the frame pointers and the frame tables), but the system's unwinder cannot pass through this compiler's frames: a backtrace of the system's library stops at them, and another language's exceptions cannot be thrown through them. `-g`'s `.debug_frame` is there either way ([`docs/c.md`](c.md), "Objects and libraries"). |
| `--stack-size=<n>[K\|M\|G]` | The main thread's stack, in bytes (any target): on Windows the image's stack reserve (default 8 MiB; 64 KiB committed at first; the threads of `std/thread` and `thrd_create` have 8 MiB whatever it says); on macOS `LC_MAIN`'s stack size (default: the system's 8 MiB); on WebAssembly the stack in linear memory (default 1 MiB). On Linux the main thread's stack is the system's limit (`ulimit -s`) and the option has no effect. |

### The standard library

| Option | |
|---|---|
| `--std=<dir>` | The standard library's directory. Otherwise `$AXIOM_STD`, else `std/` next to the compiler's `bin/` directory, else `../share/axiom/std`, else the `std/` of the current directory. The libraries (`import "lib/..."`, spec §4.1) are the directory named `lib` beside it, so `--std=/opt/axiom/std` reads them from `/opt/axiom/lib`. |

## Environment variables

| Variable | |
|---|---|
| `AXIOM_STD` | The standard library's directory, when `--std` is not given (and so the libraries', `lib/` beside it). |
| `AXIOM_CACHE` | The cache directory: compiled modules in `<cache>/obj/`, git dependencies in `<cache>/`. Otherwise `$XDG_CACHE_HOME/axiom`, else `~/.cache/axiom`. |
| `AXIOM_UPDATE_URL` | The repository `axiom update` updates from, instead of `https://github.com/paulhankin/axiom`: a mirror whose `releases/download/v<version>/` holds the release archives and `SHA256SUMS`, and which git can fetch from. |
| `AXIOM_JOBS` | How many modules (`--units=module`), or parts of an optimized program, are compiled at once: the number of processors by default. The output does not depend on it. |
| `AXIOM_OVERFLOW_LOG` | Read by a program built with `--overflow=report`, not by the compiler: the file its reports of overflows are appended to, instead of its standard error. |
| `AXIOM_CACHE_LIMIT` | The size the compiled-module cache is kept under after a build: a number of bytes, or one with a `k`, `m` or `g` suffix; `0` for no limit; 2 GiB by default (spec §16.7). |

The variables that switch on debugging output inside the compiler are listed in
[`cmd/axiom/README.md`](../cmd/axiom/README.md).

## Exit codes

| Code | |
|---|---|
| 0 | Success. For `axiom test`, every selected test passed; for `fmt --check`, every file is canonical. |
| 1 | The program has errors, a test failed, or a file is not canonical. |
| 2 | Invalid invocation (an unknown option, a missing input, a tool the command needs), or an internal compiler error. |

A program built by `axiom build` exits with `main`'s result; a trap or a crash exits
with a report and a stack trace on stderr (spec §16.4) and a non-zero status.

## Running WebAssembly output

The runtime's node host runs a `.wasm` program: `node <std>/internal/runtime/host.mjs
program.wasm [args]`, where `<std>` is the standard library's directory. It provides the
host functions the standard library uses (files, sockets, time, threads) on Node.js 18
or later.
