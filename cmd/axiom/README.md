# axiom — the Axiom compiler

The Axiom compiler, written in Axiom. It is built by an earlier build of itself, the
seed ([Bootstrapping](#bootstrapping)), and has its own code generation: the
compiler lowers programs to its own SSA IR, optimizes it, and generates WebAssembly
(wasm32, wasm64), x86-64 or AArch64 code, which its own linkers turn into `.wasm` modules
and Linux executables. The compiler, and the programs it builds, need nothing but the C
library: no LLVM, no C compiler, no `ld` or `wasm-ld`. (A C toolchain is used only to
compile C sources that a program links in.)

It also has the formatter, `axiom fmt` (spec §16.5):

```
$ axiom fmt <file.ax | dir>... [--check] [--stdout]
```

It rewrites each file (every `.ax` file under a directory) in the canonical layout and
tidies its imports: each run of imports is sorted by path, duplicate and unused imports
are removed (except a package import, or a module with tests, since importing it runs
them), and a standard library module used as `name.x` but never imported is added.
`--check` changes nothing: it lists the files that are not canonical and exits with 1 if
there are any. `--stdout` prints the result instead. A file with a syntax error is
reported and left alone, and so is one whose formatted text would not lex to the same
tokens and comments (an internal error). The repository's sources are kept canonical
(`cmd/axiom/internal/tests/run.mjs` checks them, and the examples in `cmd/axiom/internal/tests/fmt`).

## Bootstrapping

```
$ cmd/axiom/bootstrap.sh
```

| Stage | Compiler | Built by |
|---|---|---|
| 0 | the seed: `$AXIOM_SEED`, or the release `cmd/axiom/seed.toml` pins, downloaded once into the cache and checked against its pinned hash ([`docs/bootstrap-chain.md`](../../docs/bootstrap-chain.md)) | an earlier build |
| 1 | `cmd/axiom/build/axiom1` | stage 0 |
| 2 | `cmd/axiom/build/stage2/axiom`, copied to `cmd/axiom/build/axiom` | stage 1 |
| 3 | `cmd/axiom/build/stage3/axiom` | stage 2 |

The script fails unless stages 2 and 3 are bit-identical (the fixed point). Stage 2
does not depend on the seed: any seed that compiles the sources correctly gives the
same one. The sources, and the standard library modules they import, are written in
the language the pinned seed accepts; a newer feature needs a new seed first
(`cmd/axiom/seed.sh`). `OPT=-O0`
builds the stages without optimization, which is faster. `CROSS=1` also builds stage 2
for the other architecture and checks, under qemu, that it generates exactly the same
code.

To build the compiler by hand with any existing Axiom compiler:

```
$ axiom build cmd/axiom/src/main.ax --target=native -O2 -o axiom
```

`cmd/axiom/build/axiom` finds the standard library and the runtime as `std` in the
repository above the executable, or by `--std`, or by `$AXIOM_STD`.

## Targets and processor extensions

```
--target=wasm32 | wasm64 | x86_64 | aarch64 | aarch64-macos | x86_64-macos | x86_64-windows | aarch64-windows
        | native   (default wasm32)
--cpu=<preset>
--features=+ext,-ext
```

| Target | `--cpu` presets | Extensions (`--features`) |
|---|---|---|
| wasm32, wasm64 | `mvp`, `generic` (default), `bleeding-edge` | `simd128`, `bulk-memory`, `nontrapping-fptoint`, `sign-ext`, `mutable-globals`, `atomics`, `multivalue`, `relaxed-simd`, `tail-call` |
| x86_64, x86_64-macos, x86_64-windows | `x86-64` (= `generic`), `x86-64-v2`, `x86-64-v3`, `x86-64-v4`, `haswell`, `skylake`, `icelake-server`, `sapphirerapids`, `graniterapids`, `alderlake`, `arrowlake`, `znver3`, `znver4`, `znver5`, `native` | `sse3`, `ssse3`, `sse4.1`, `sse4.2`, `popcnt`, `lzcnt`, `bmi`, `bmi2`, `avx`, `avx2`, `fma`, `cx16`, `aes`, `pclmul`, `sha`, `f16c`, `movbe`, `adx`, `avx512f`, `avx512cd`, `avx512bw`, `avx512dq`, `avx512vl`, `avx512ifma`, `avx512vbmi`, `avx512vbmi2`, `avx512vnni`, `avx512bitalg`, `avx512vpopcntdq`, `avx512bf16`, `avx512fp16`, `gfni`, `vaes`, `vpclmulqdq`, `avxvnni`, `sha512`, `sm3`, `sm4`, `avx10.1`, `prfchw` |
| aarch64, aarch64-macos, aarch64-windows | `armv8-a` (= `generic`), `armv8.1-a`, `armv8.2-a`, `armv8.3-a`, `neoverse-n1`, `neoverse-n2`, `neoverse-v1`, `neoverse-v2`, `apple-m1` ... `apple-m4`, `native` | `lse`, `rcpc`, `dotprod`, `cssc`, `aes`, `sha2`, `sha3`, `sha512`, `sm4`, `crc`, `rdm`, `fp16`, `fhm`, `bf16`, `i8mm`, `sve`, `sve2`, `dit`, `sme` |

The names and their bits are std/os/cpu.ax's, which the compiler imports: programs see
the same names through `@target_has` and `@cpu_has` (spec §13.4). An extension implies the
ones it builds on (`+avx512bw` adds `avx512f`, `avx2`, `avx`, ...), and `-avx` removes
everything that needs AVX.

`--target=native` means this machine's architecture with `--cpu=native`: the extensions
the processor reports (`cpuid` on x86-64, so also on Windows; the system on AArch64),
through std/os/cpu.ax. `--target=x86_64` and `--target=aarch64` default to the baseline.
A native program built for more than the baseline checks the processor before `main`
(std/os/cpu.ax's `require`, compiled for the baseline) and exits with a message naming
what is missing, rather than dying on an unsupported instruction.

Each function is compiled with the build's extensions, or with more: a function declared
`@features(...)` or each version of an `@multiversion(...)` one (spec §13.4) carries its
own set in the IR (`ir.Func.features`). An `inline` function gets one instance per set of
extensions it is called with (codegen.ax `get_callee`), so its `@target_has` answers for
the function it is inlined into. The backends switch to the set while they compile the
function, and the inliner never moves code into a function with fewer extensions.
Without an extension the backends use a baseline sequence with the same result, so the
choice never changes what a program computes:

- **wasm**: SIMD and threads (shared memory) are checked against `simd128` and `atomics`.
- **x86-64**: SSE2 is the baseline. SSSE3 (`pshufb` shuffles, `pabs`), SSE4.1 (rounding,
  `pmulld`, `pextr`/`pinsr`, 64-bit lane equality, min/max), SSE4.2 (64-bit lane
  compares), POPCNT, LZCNT, BMI1 (`tzcnt`), BMI2 (`shlx`...), AVX (three-operand VEX
  encoding of all SSE instructions) and FMA are used when enabled. With AVX2, 256-bit
  vectors live in ymm registers (VEX.L); with AVX-512 F and BW, 512-bit vectors live in
  zmm registers (EVEX, with the compressed displacements; with VL, zmm16-31 first),
  compares go through a mask register (`k1`): a select of a compare picks lanes
  with `vpblendm*` or merges the operation computing one side into the other
  (`vsubps zmm{k1}`), an and of a compare zeroes lanes (`{k1}{z}`), ands of
  compares are masked compares, tests against zero are `vptestm*`, and
  `@bitmask` reads `k1`; the compare is expanded into lanes (`vpmovm2*`) only
  where a vector of it is needed. `@bitmask`, `@any_true` and `@all_true` of
  other vectors go through `vpmov*2m`/`kmovq`. Constants stay in registers,
  splats of 32- and 64-bit ones broadcast from 4 or 8 bytes (an EVEX `{1toN}`
  operand where they are read once), and the register allocator builds them
  again where it would otherwise spill them (`mc.set_remat`). Where the extensions
  have them, `@swizzle`/`@swizzle2` are one `vpermd`/`vperm*`/`vpermt2*` (out-of-range
  lanes zeroed through a mask), constant shuffles one instruction (`vpmovzx*` for a
  widening with zeros, `punpck*`, `pshufd`, `vshufi64x2`) or else a permute, vector `@int_from_float`/`@float_from_int` `cvt*` instructions,
  `@load_partial`/`@store_partial` masked moves, per-lane shift counts `vpsllv*`/`vpsrlv*`/
  `vpsrav*`, vector `@clz`/`@popcount` `vplzcnt`/`vpopcnt`, and `@select` of
  other masks one `vpternlogd`: `codegen.ax` makes intrinsics (`ir.IN_PERM` ...) or vector casts for the
  builtins where `x64caps.ax` says `x64.ax` selects them (`perm_ok` and the like), and lowers them
  generically elsewhere. Operations without a single instruction at that width are split
  into halves first (`vsplit.ax`), so the choice never changes a result.
- **AArch64**: the FP and Advanced SIMD (NEON) baseline covers everything; LSE replaces
  the load-exclusive / store-exclusive loops of atomic read-modify-write and
  compare-and-swap with single instructions.

The cryptographic builtins (`@x86_aesenc`, `@x86_clmul`, `@arm_sha256h`, ..., spec §13.5)
are IR intrinsics (`ir.IN_AESENC` to `ir.IN_CRC32C_A`) that each backend encodes as its one
instruction; `@x86_*` ones on 256- and 512-bit vectors are split into 128-bit parts unless
the function has VAES or VPCLMULQDQ.

Programs for another architecture are linked without a cross toolchain. `axiom test`
and `axiom profile` run them under `qemu-<arch>` (with the target's C library from
`/usr/<arch>-linux-gnu`) when the target is not the machine's.

`--target=aarch64-macos` (also `aarch64-apple-darwin` or `macos`) builds a Mach-O
executable for Apple silicon, from any host: position independent, dynamically linked
against `/usr/lib/libSystem.B.dylib`, with an ad-hoc code signature (macOS refuses
unsigned arm64 code), so it runs without Xcode. The CPU defaults to `apple-m1`. On a Mac,
`--target=native` means this target. Apple's ABI differs from AAPCS64 in two ways the
backend follows: variadic arguments go on the stack in 8-byte slots, and `x18` is
reserved (it already was). The compiler bootstraps on a Mac (from the `macos-aarch64`
seed) and the test suite passes there natively. `axiom
test` runs each test in a new process of the test binary (forked, then exec'd: macOS's
system services do not work in a forked process that has not exec'd); `axiom profile`
samples with a thread that meters each thread's CPU time through Mach
(`std/internal/runtime/profile_darwin.ax`; `setitimer` fires at a third of the rate asked for).

An `extern "C" "name"` block names the library its functions come from: a framework
(`"AppKit"`, `"Metal"`, `"AudioToolbox"`, ...), `"objc"`, `"System"` (libSystem), a
library in `/usr/lib` (`"z"`, `"libz.1.dylib"`) or a path; each is an `LC_LOAD_DYLIB`,
its symbols bound with its ordinal. Functions of another system's libraries (Windows
DLLs here, Apple frameworks in `plink.ax`) are linked to the runtime's
`ax_unavailable`, which reports the call: a program can support both systems and
choose at run time (lib/graphics/gpu, lib/os/window). Not yet: linking C code or `-l`
libraries, and structs passed to or returned from C functions (lib/os/objc explains
the workarounds).

`--target=x86_64-windows` (also `x86_64-pc-windows-msvc` or `windows`) builds a PE32+
console executable for Windows 10 or later, from any host: position independent (base
relocations), importing what the runtime calls from `kernel32`, `ntdll`, `ws2_32` and
`bcrypt`; no C runtime. `--subsystem=windows` makes it a GUI program instead, which
opens no console window (its standard streams are closed unless redirected), and
`--icon=app.ico` gives it an icon (an `.rsrc` section holding the icon file's images),
which Explorer, the taskbar and shortcuts show. Every function uses the Windows x64 calling convention:
arguments by position in `rcx`, `rdx`, `r8`, `r9` or `xmm0`-`xmm3`, then on the stack
above 32 bytes of shadow space; `rsi`, `rdi` and `xmm6`-`xmm15` are callee-saved (the
latter saved below the pushed registers). Every function with a frame has unwind
information (`.xdata`) and an entry in the function table (`.pdata`, the image's
exception directory), describing its prologue relative to `rsp`, so the system can walk
the stack through Axiom code: without it, an exception a DLL raises to catch further up
(or a stack trace) cannot get past an Axiom frame. Thread-locals are the image's TLS directory,
found through `gs:[0x58]` and `_tls_index`. Debug symbols go in a program database
next to the executable (`prog.pdb` for `prog.exe`; `--pdb=off` for none), which the
executable names in its debug directory: every function's name and extent, and line
tables (each instruction keeps the line of the source it came from, through the
optimizer, and the encoder records where the line changes), so Visual Studio, WinDbg and
the system's symbol handler name Axiom frames and show their source. On Linux, `axiom test` runs Windows tests
under Wine (`wine64` on the `PATH`), and so does the test suite:

```
$ WINEDEBUG=-all AXIOM=cmd/axiom/build/axiom AXIOM_NATIVE_TARGET=x86_64-windows \
  AXIOM_NATIVE_EXEC=wine64 node cmd/axiom/internal/tests/run.mjs --native
```

Not yet: linking C code or `-l` libraries (issue #7).

Two more targets pair each architecture with the other system. They build, and their
executables are checked structurally (below), but **neither has been run on a real
system yet**:

`--target=x86_64-macos` (also `x86_64-apple-darwin`) builds a Mach-O executable for an
Intel Mac (macOS 11 or later: the runtime waits with `__ulock_wait2`), with `mlink.ax`
as for Apple silicon: CPU type x86-64, stubs `jmp [rip + slot]`, the x86-64 relocations
(calls and RIP-relative references, the GOT and its relaxation to `lea`, absolute
addresses rebased or bound, thread-locals' offsets in the block), an ad-hoc signature
(which x86-64 does not need, and which does no harm). The calling convention is
x86-64 System V, as on Linux; thread-locals are the block whose address a TSD slot
holds, read through `gs` (`gs:[axiom.tls_key]`, the slot's byte offset). libSystem's
x86-64 functions whose structures have 32-bit inode numbers (`stat`, `readdir`, ...) are
bound to their `$INODE64` variants, whose layouts are arm64's and the runtime's.
`std/internal/runtime/darwin.ax` reads the x86-64 thread state from a signal's context;
the frameworks' modules pass structs of more than 16 bytes on the stack there
(lib/os/objc). The CPU defaults to `x86-64-v2`.

`--target=aarch64-windows` (also `aarch64-pc-windows-msvc`) builds a PE32+ executable
for Windows on ARM64 (machine `0xAA64`), with `plink.ax`: thunks `adrp x16; ldr x16;
br x16` through the import address table, the AArch64 relocations, `memcpy`,
`memmove` and `memset` from `msvcrt.dll`, and every function with a frame described
by ARM64 unwind records (`a64unwind.ax`; `.pdata` entries of 8 bytes): one code per
prologue and epilogue instruction, the frame allocated in two steps so that the saved
registers are within the codes' reach, `add x29, sp, #D` (which leaves `x29` as it is)
after the saves of a function whose stack pointer moves, so that unwinding finds them
from `x29`, and a large frame's pages probed below `sp` in a loop before one
allocation. The calling convention is AAPCS64, but a variadic function's arguments,
named ones too, all go as in the image of a stack whose first 64 bytes are `x0`-`x7`
(floating-point values as their bits, no homogeneous aggregates; a structure may
straddle `x7` and the stack), and a variadic C definition reserves 64 bytes above its
frame record for `x0`-`x7` (`ir.Func.va_home`), below its stack arguments, so that a
`va_list` is a pointer over both. Thread-locals are `TEB.ThreadLocalStoragePointer`
(`[x18, #0x58]`) indexed by `_tls_index`. The PDB records the ARM64 machine. Wine runs
only x86-64 programs, so `axiom test` and `axiom profile` for this target need Windows
on ARM64; `axiom test --no-run=<file>` builds the test binary anywhere.

The suite checks these executables without running them: `cmd/axiom/internal/tests/macho.mjs`
(load commands, segments, rebase and bind streams, symbols, signature, every stub through
a bound GOT slot, every recorded call to a function's start or a stub) and
`cmd/axiom/internal/tests/pe.mjs` (headers, imports, base relocations, the TLS and
exception directories; for ARM64 every function's unwind record decoded and matched,
code for code, against its prologue and epilogues, every `bl` to a function or a thunk,
every thunk to an import address table slot, the PDB's GUID and functions). A
build-only run of the whole suite builds every test program for such a target and checks
it so:

```
$ AXIOM=cmd/axiom/build/axiom AXIOM_NATIVE_TARGET=aarch64-windows AXIOM_NATIVE_EXEC=none \
  node cmd/axiom/internal/tests/run.mjs --native
```

## How code is generated

| Module | What |
|---|---|
| `ir.ax` | The SSA IR: types, values, instructions, blocks, functions, globals; a builder that folds constants; a printer (`--emit=ir`) |
| `codegen.ax` | The checked program to IR (monomorphization, statements, expressions, each instruction's source line), over `cgbuiltin.ax` (the builtins, which reach `codegen.ax`'s expressions through a function it sets), `cgbase.ax` (what both use: function instances and their symbols, globals, strings and constants, the processor's extensions, arithmetic) and `cgctx.ax` (its options, the unit's IR module, builder and tables, small IR helpers); `cgrt.ax`: traps, stack traces (each call's site record, or the shadow stack), the stack limit, frame tables; `cgmain.ax`: a run (`codegen_program`), the native entry and the runtime's exports |
| `vsplit.ax` | 256- and 512-bit vector instructions the target cannot compute at that width become instructions on halves (down to 128 bits, which every target has): lane-wise operations piece by piece, the rest combined (reductions per piece and across them, a swizzle per table piece, shuffles of the pieces they read). Where a kept instruction meets split values, or the reverse, the pieces are joined or taken apart with shuffles a wide target selects as `vinserti128`/`vextracti128` (`*64x4` for 512 bits) |
| `lower.ax` | Target-independent lowering: aggregates to memory, the internal calling convention (aggregates of up to four scalars as those scalars, larger ones by pointer to a copy the callee only reads, results through an sret pointer), and splitting vector operations a target cannot do into lanes |
| `passes.ax` | The optimization pipeline (below) |
| `opt.ax` | mem2reg (SSA construction), constant folding, CFG simplification, dead code elimination; dominators, loops, critical edge splitting; code layout (loops contiguous, exit tests after the body, trap paths last, the successors static prediction says are unlikely out of the straight path: equalities false, signed values not negative), constants hoisted out of loops and comparisons compared again in the blocks that branch on them, for the native backends |
| `combine.ax` | Instruction combining: algebraic identities, canonical forms, comparisons (constant ranges, extensions, the forms overflow checks take), narrowing (phis of booleans kept as `i8` to `i1`), loads of constants, an operation common to a phi's inputs done once after the join, idioms (the byte swaps ending a bit reversal as `bswap`/`rev` on the native targets, `@bitmask` of a vector and-ed with a constant, a select of `x != 0` and a function of `clz(x)` that gives the same for 0), and a select between `h op T[i]` and `h` where if-conversion loads `T[i]` from an element of the constant table `T` that is `op`'s identity where the condition fails (the select goes) |
| `copies.ax` | Copies of aggregates that are only read: a stack slot filled by one whole copy and then only read (loaded, copied, passed by value) reads the source instead, when the source cannot change while it is read (a constant, a by-value parameter, a slot written only before the copy); a copy of a copy reads the first source when nothing writes memory between them; a call's result copied into the function's own result is written there directly; a slot copied whole into a variable's slot and not used again is that variable's slot. Copies and vector loads out of a slot filled piece by piece (fields stored one at a time, halves copied in) are split at the pieces, each part taken from where it was written, since a processor cannot forward several narrow stores to one wide load; writes to slots of bytes nothing reads go. Lowering marks by-value arguments and result slots (`ir.EXT_BYVAL`, `ir.EXT_SRET`) |
| `tailrec.ax` | A function's calls of itself in tail position (`return f(...)`, or `return x + f(...)` with an associative and commutative integer operation, gathered in an accumulator) as a loop |
| `slots.ax` | Stack-slot liveness, once the other passes are done: per slot over the CFG, from where some write of it may have run to the last read before it is overwritten whole, and everywhere after its address goes where it cannot be followed (a call parameter that keeps no pointer, found over the module, is not such a place). Slots copied into each other at the same offset whose contents are never needed at the same time become one and the copy goes; then slots that never interfere share their bytes (stack colouring), the largest first |
| `sroa.ax` | Scalar replacement of aggregates: stack slots split into scalar fields, copies of constants replaced by the constant |
| `gvn.ax` | Global value numbering over the dominator tree with memory (redundant loads, store-to-load forwarding, alias analysis), facts from branch conditions, bounds between values and upper bounds of values (bit counts, masks, minimums, constant tables, loop phis by induction), which decide bounds and overflow checks and shift guards; loads at joins (partial redundancy) |
| `dse.ax` | Dead stores (over `gvn.ax`'s locations and alias queries), shadow stack pushes and pops (and their records moved to the paths that read them) |
| `loopopt.ax` | Loop passes over `gvn.ax`'s memory model: loop-invariant code motion, locations promoted to registers across loops, loop guards, memset idioms, loop ranges split at bounds checks, code sinking, strength reduction of addresses |
| `thread.ax` | Jump threading (also over comparisons of one value that branches above decide, with SSA repair of the values used beyond; a block that branches on a phi of conditions copied into the predecessors computing them; a phi of constants that a dominating branch decides replaced by its condition) and if-conversion (selects; stores in both arms merged; a load from a constant global speculated through a select of its address; nested tests of one value merged into one range check) |
| `slp.ax` | Straight-line code as vector operations (x86-64): a mask of comparisons of neighbouring array elements with one constant (`a[k] == c` in bit k, or-ed together) is one vector compare of the elements loaded together (a masked load with AVX-512, else scalar loads put in a vector) and `@bitmask`; a sum of neighbouring bytes (`s += a[k]` unrolled, zero-extended or wrapping at 8 bits) is vector loads of them summed by `psadbw` |
| `unroll.ax` | Full unrolling of loops with a small constant trip count (after inlining), partial unrolling (up to four times, the leftover iterations peeled) of larger ones, and chains of `x == k` tests storing one value at addresses linear in `k` made one range check and one store |
| `inline.ax` | Inlining bottom-up over the call graph (and the calls inlining brings in), interprocedural constant propagation, dead functions |
| `outline.ax` | Cold region outlining: the uncommon path of a small function that makes calls moves into a function of its own (not from a branch inside a loop, where neither side is known to be uncommon) |
| `kernel.ax` | What `std/par` needs (spec §12.11): the check that kernels and what they call can run on a GPU, and the list of them |
| `ptx.ax` | NVIDIA GPUs: a kernel's optimized IR as PTX text, which the program has as a constant (`cgmain.ax`, `compile_kernels`; `AXIOM_DUMP_KERNEL_IR=<file>` writes the IR). The tests run it in `std/internal/par/emulator.ax` |
| `wasm.ax`, `wobj.ax` | WebAssembly: structured control flow from the CFG, stackification, the encoder, relocatable object files (the same format as LLVM's) |
| `wlink.ax` | The wasm linker: memory layout, function table, exports, shared memory for threads |
| `ftab.ax` | Native frame tables: each call's return address mapped to its call-site records (below) |
| `mach.ax` | Machine IR shared by the native backends, liveness, static block frequencies (with the layout's prediction), copy coalescing and greedy register allocation (largest intervals first, evicting cheaper ones) with live-range splitting (around calls, at loop and block boundaries; reloads placed where the value is next used) and spilling (values rebuilt rather than stored, such as stack arguments and hoisted constants, split the same way, built again where a piece starts; their uses weighed by what a register saves), redundant reloads and spill stores removed (`AXIOM_DEBUG_RA=<function name suffix>` prints the allocator's decisions for x86-64) |
| `isel.ax` | Instruction-selection helpers both native backends use: constants and operand tests, use counts and address folding before selection, phi copies as parallel moves, the layout of globals in the object |
| `x64.ax`, `x64caps.ax`, `x64emit.ax`, `x64enc.ax` | x86-64 instruction selection (System V ABI; loads folded into memory operands) and register allocation (`x64.ax`); what it selects as one instruction with the function's extensions, which `codegen.ax` asks (`x64caps.ax`); peepholes on the allocated code, frame layout, unwind information and code placement (`x64emit.ax`; knobs for measuring placement, such as `AXIOM_X64_FPAD=<bytes>` in front of every function: see the head of `x64emit.ax` and the table below); the encoding of machine instructions (`x64enc.ax`) |
| `a64.ax`, `a64enc.ax` | AArch64 instruction selection (AAPCS64), frame layout, encoding |
| `elf.ax`, `elfpack.ax` | ELF relocatable objects: writing, and reading them back for the linker; the compact form of the unit cache's objects (`elfpack.ax`), which unpacks to the same bytes |
| `nlink.ax` | What the native linkers share: the input objects' symbols and sections, the GOT, placing sections by class, and AArch64 and x86-64 relocations |
| `elink.ax` | The ELF linker: a static executable when nothing needs the C library, otherwise a dynamically linked one against `libc.so.6` (own `_start`, PLT and GOT, symbol versions, thread-local storage, a symbol table for debuggers and profilers) |
| `mlink.ax` | The Mach-O linker for `aarch64-macos` and `x86_64-macos`: the same ELF objects laid out in `__TEXT`/`__DATA` segments, import stubs and a GOT bound through dyld opcodes (libSystem, frameworks and dylibs by ordinal), rebases, the symbol table and export trie, `LC_MAIN`, and the ad-hoc code signature (SHA-256 per 4 KiB page) |
| `plink.ax` | The PE linker for `x86_64-windows` and `aarch64-windows`: the same ELF objects in `.text`, `.rdata`, `.idata`, `.data` and `.reloc` sections; the import directory (each Windows function's DLL from its name), thunks, a GOT for our own symbols, base relocations, the TLS directory and the entry point |
| `lstub.ax` | Machine code the linker supplies: the system call and thread-creation stubs, the signal return trampoline, the static `_start`, and `memcpy`/`memmove`/`memset` on AArch64 |
| `target.ax` | Architectures, CPU presets, extensions, host detection |
| `backend.ax` | Lowering, optimization and the target's code generator; a large program (native, linked by our own linker) in parts after inlining: its functions dealt out to a few parts by their size (by the program alone, so the executable is the same on any machine), each part finished and compiled in a forked process to an object of its own, the module's internal symbols global under names made unique (`isel.ax`), which the linkers' symbol tables show without the suffix |

Native programs include the runtime written in Axiom, which uses no C library:
`std/internal/runtime/linux.ax` (system calls on x86-64 and AArch64), `std/internal/runtime/native.ax` (the host
ABI used by `std/io`, `std/net` and threads, a DNS resolver, crash reports with stack
traces),
`std/internal/runtime/test_main.ax` (the forking test runner of `axiom test`),
`std/internal/runtime/profile.ax` (the sampling profiler of `axiom profile`; its raw output, shared with the
macOS and Windows profilers, is `profile_out.ax`) and `std/internal/runtime/rt.ax`
(software `fmod` and `fma` where the target has no instruction).
On macOS `std/internal/runtime/darwin.ax` replaces `linux.ax` and `native.ax`: the same host ABI over
`libSystem` (whose system call numbers are private), translating error and signal
numbers to the Linux values the ABI uses, with `kqueue` for file watching and
`__ulock_wait2`/`__ulock_wake` for `wait`/`notify`. Thread-local blocks are found
through a pthread key, since the linker does not emit Mach-O thread-local variables.
On Windows `std/internal/runtime/windows.ax` does the same over the Win32 API: UTF-16 paths, a
table from the ABI's small handles to Windows handles and sockets, `CreateProcessW`
with C-runtime quoting, `ReadDirectoryChangesW` for watching, `RtlWaitOnAddress` for
`wait`/`notify`, and a vectored exception handler for crash reports. Windows cannot
fork, so `std/internal/runtime/test_main_windows.ax` runs each test in a new process of the test
program; both test runners share `std/internal/runtime/test_report.ax`.

## Testing

```
$ node cmd/axiom/internal/tests/run.mjs                                 # the whole suite, any options
$ node cmd/axiom/internal/tests/std_opt.mjs                             # std's tests at -O2 on both targets, with checks
$ cmd/axiom/difftest.sh                                    # the suite in its configurations, and the fuzzer
$ cmd/axiom/fuzz/run.sh 1 20                               # the backends against each other on random programs
$ cmd/axiom/build/axiom test cmd/axiom/src/util.ax --target=native
```

`std_opt.mjs` builds and runs every std module's tests at `-O2` (or the level given)
for wasm32 and native, one module per job, with `AXIOM_CHECK_CINTS=1` (no pass changes a
shared constant) and `AXIOM_POISON=1` (released memory is poisoned, never reused). Run it
after changing the optimizer or a backend: the std tests are the largest programs the
suite has. With `--sanitize=address` (and a longer `--test-timeout=ms`: the
sanitizer makes code 3–4 times slower) it also checks every std test for memory errors
and leaks.

`difftest.sh` runs the test suite for wasm32 and native code at `-O0` and `-O2` and in whole-program
mode (and for AArch64 under qemu when available), and fuzzes the backends. The fuzzer
(`fuzz/gen.py`) writes programs that apply every integer, floating point and SIMD
operation to edge values, on vectors of 128, 256 and 512 bits; the output of every backend
and extension level (x86-64 from SSE2 to AVX-512, AArch64 under qemu) must match that
of the WebAssembly build under node exactly, so the backends are checked against each
other.

The test suite can run AArch64 code on an x86-64 machine:

```
$ AXIOM_NATIVE_TARGET=aarch64 \
  AXIOM_NATIVE_EXEC="qemu-aarch64 -L /usr/aarch64-linux-gnu" node cmd/axiom/internal/tests/run.mjs --native
```

(`apt install qemu-user libc6-arm64-cross gcc-aarch64-linux-gnu`; the C compiler is for
the suite's C host functions.) `AXIOM_DUMP_IR=<file>` makes the compiler write the
optimized IR of each compilation, for debugging.

## Debugging the compiler

Environment variables that switch on debugging output or change a heuristic. None is
part of the interface; the code-placement knobs are part of the object cache's key, so
builds with different settings do not share objects.

| Variable | |
|---|---|
| `AXIOM_DUMP_IR=<file>` | Append the optimized IR of every compilation to `file`. |
| `AXIOM_DUMP_SPLIT=<file>` | Append the IR after vectors wider than the target's are split. |
| `AXIOM_IR_RAW=1` | With `--emit=ir`, write the IR before optimization. |
| `AXIOM_DEBUG_RA=1` | Print each function's machine code with virtual registers, before and after register allocation (`mach.ax`). |
| `AXIOM_UNROLL_MAX=<n>` | Unroll only the first `n` loops of the build (bisecting an unrolling bug). |
| `AXIOM_POISON=1` | Fill dead IR values and blocks with `0xA5` instead of reusing them, so a use after free in a pass is caught. |
| `AXIOM_CHECK_CINTS=1` | Check after every pass that no shared integer constant was changed in place. |
| `AXIOM_CHECK_IR=1` | Check after optimizing that each instruction's operands from its own block (but a phi's) come before it, and stop at the first that does not. The test suite sets it. |
| `AXIOM_X64_FPAD=<bytes>` | Bytes in front of every function (before alignment): builds with different values place code differently, for measuring placement effects. |
| `AXIOM_X64_FALIGN=<a>` | Functions start at multiples of `a` bytes (default 16). |
| `AXIOM_X64_LALIGN=<a>`, `AXIOM_X64_LMAX=<n>`, `AXIOM_X64_LMODE=1\|2` | Hot loop tops aligned to `a` bytes (default 0: not aligned) with at most `n` bytes of nops (default 15); mode 1 (default) aligns the targets of backward jumps, 2 any loop block not often fallen into. |
| `AXIOM_X64_JCC=1` | No jump, call or return ends within or crosses a 32-byte boundary in a way the compare-and-jump erratum penalizes (see the head of `x64emit.ax`). |
| `AXIOM_TIMES=1` | Print the time each phase of a build takes (parsing and checking, IR, the optimizer's phases, machine code, linking; each part's, for a program compiled in parts), with the memory in use and taken from the system after it, and how much of each of the compiler's arenas is used. |
| `AXIOM_PARTS=<n>` | Compile the program in `n` parts (`backend.ax`), whatever its size; `1` for one. The test suite's stress run of parts sets it. |
| `AXIOM_PROFILE=<file>`, `AXIOM_PROFILE_HZ=<rate>` | Read by a program built with the profiler: where to write raw samples and how often to take them. `axiom profile` sets them. |

The test suite's own variables (`AXIOM_TEST_JOBS`, `AXIOM_TEST_SKIP_PLATFORM`,
`AXIOM_NATIVE_TARGET`, `AXIOM_NATIVE_EXEC`) are described at the head of
`cmd/axiom/internal/tests/run.mjs`, and the user-facing ones (`AXIOM_STD`,
`AXIOM_CACHE`, `AXIOM_CACHE_LIMIT`) in `docs/cli.md`.

## Optimization

`-O0` runs mem2reg, constant folding, CFG simplification and dead code
elimination. `-O1` adds, per function: instruction combining, jump threading,
if-conversion, scalar replacement of aggregates, global value numbering,
dead store elimination, shadow stack push/pop removal, copy and fill loops
as memory operations (memmove when the destination does not start inside
the source, memcpy for C's restrict, memset), loop-invariant code motion and
code sinking. `-O2` and `-O3` add loop vectorization (counted loops of
element-wise arithmetic and integer reductions over arrays, with a runtime
dependence check; searches over aligned vectors; x86-64 and AArch64), switches
of constants as table lookups, cold
region outlining, interprocedural constant propagation and inlining
(whole-program units by default), after which each function is simplified
again, then unroll loops with a constant trip count (fully when small,
else partially; and simplify those functions again), and split loop ranges at their bounds checks. The backends
then lay out loops, hoist constants, fold loads into memory operands
(x86-64) and allocate registers with live ranges that have holes.

At `-O2` and above, a call in tail position whose callee the function's frame
does not concern (no local's address reaches it, no call record for stack traces
but a C call's, its stack arguments fit where the caller's came in) is a sibling
call (`tailrec.ax`: `mark_sibling_calls`): the native backends restore the
frame and jump to the callee, so mutual recursion and handlers that call the
next one do not grow the stack. WebAssembly makes ordinary calls (its tail-call
instructions are not available everywhere, and the compiler has no switch for
WebAssembly extensions).

If-conversion keeps a branch when the chosen value goes into the address of
a load (a heap or tree walk), where a predicted branch lets the load start
early.

Native code keeps stack traces without the shadow stack's call records (spec
§16.4.1, "Frame tables"): every function that makes a call keeps a frame
pointer, each call carries its chain of site records (`ir.Chain`: its own,
then those of the calls inlined around it, which the inliner appends as it
inlines), and the backends follow each call with an entry in the section
`axiom_rets` (`ftab.ax`) that the linkers place together. A trap
(`axiom.trap` calls the runtime's `ax_stack_walk` with its own frame) or a
crash (from the signal's context) walks the frame pointers and fills the
thread's shadow stack as the calls would have (`std/internal/runtime/trap_format.ax`,
`walk_frames`). Profile builds, `--sanitize=address` and WebAssembly keep
the shadow stack.

There, the shadow stack for stack traces is ordinary memory to the optimizer, with
two facts it may use: the program never computes a pointer to it, and every
call leaves its depth as it found it. A call site's record is written just
before the calls and traps that can read it, so the common path of an
inlined function with a slow path writes none. Traps, stack traces and
error return traces are the same at every optimization level
(cmd/axiom/internal/tests/traces).

`BASE=<compiler> cmd/axiom/bench.sh` compares the code with another build's (an
earlier commit's, a release's): the compiler built by each on the same job, and the
programs in `cmd/axiom/bench/` (sieve, hash map, sorting, matrix and n-body, word
counting) built by both.

## Layout of the front end

The front end was ported from the C sources of the bootstrap compiler that first built
it (`docs/bootstrap-chain.md` says where that compiler last existed), and its modules
follow them. Axiom forbids import cycles, so the mutually
recursive parts of the C semantic analysis are one module, and the AST and the semantic
types share a module.

| Module | C source | What |
|---|---|---|
| `util.ax` | `util.c` | the system (host ABI and std: memory, files, processes, tools in PATH), arenas (permanent, and per-function scratch the backends release; per thread), worker threads (shared front-end tables, per-thread overlays, memory given back), `List[T]`, interned strings, `SymMap[V]`, `I128`, formatting, merge sort, files, spans |
| `diag.ax` | `diag.c` | diagnostics, human and agent-json output |
| `lexer.ax` | `lexer.c` | tokens |
| `ast.ax` | `ast.h`, `types.h`, `builtins.h` | syntax tree, semantic types, builtin table |
| `parser.ax` | `parser.c` | LL(1) parser, operator partial order |
| `types.ax` | `types.c` | hash-consed types, substitution, printing, layout, constraints |
| `package.ax` | `package.c` | `axiom.toml`, `pkg:` imports, git dependencies |
| `modload.ax` | `sema_decl.c` | module loading (import paths, `internal/` and package visibility, cycles), the modules `axiom lsp`'s session keeps, the `Program` |
| `sema.ax` | `sema_decl.c`, `sema_expr.c`, `sema_stmt.c` | name resolution, type checking |
| `semabuiltin.ax` | `sema_builtins.c` | checking the builtins (below `sema.ax`, which it calls back through functions `sema.run` sets) |
| `semapost.ax` | `sema_decl.c`, `sema_target.c` | the checks after type checking: object sizes, recursive inline functions, processor extensions (target conditions, `@features`/`@multiversion`, builtins that need an extension) |
| `codegen.ax`, `cgbuiltin.ax`, `cgbase.ax`, `cgctx.ax`, `cgrt.ax`, `cgmain.ax` | `codegen.c` | IR generation (see above), monomorphization, traps, shadow stack |
| `header.ax` | `header.c` | C headers for `export fn`s |
| `units.ax` | `units.c` | separate compilation and the object cache: each module compiled on a worker thread, whose compiler state is thread-local (`util.ax`, worker threads) |
| `version.ax` | `version.h` | the compiler's version (`docs/releasing.md`) |
| `bin.ax` | | byte buffers for object files (little-endian integers, LEB128) and a reader for them |
| `pdb.ax` | | the program database (`<out>.pdb`) of a Windows executable: symbols and line tables for debuggers |
| `dwarf.ax`, `dbginfo.ax` | | DWARF 5 debug information (`-g`): line tables, frames, types, variables, lexical blocks, location lists |
| `axdebug.ax` | | what an Axiom program's debug information says of its types and variables |
| `dloc.ax` | | where variables are in optimized machine code (location lists), after register allocation |
| `main.ax` | `main.c` | the driver: `build`, `check`, `test`, `profile`, `new`, `cache`, `ide`, `lsp`, `doc`; argument parsing, target resolution, separate compilation, linking |
| `tester.ax` | `main.c` | `axiom test`: runs the test binary and reports its results, humanly or as agent-json |
| `profiler.ax` | `main.c` | `axiom profile`: runs a program under the sampling profiler and reports hot functions, call sites and folded stacks |
| `fmt.ax` | | `axiom fmt`: canonical layout from the token stream, imports tidied |
| `doc.ax` | | `axiom doc`: signatures and documentation of modules and items from the parsed tree (no checking; signatures as `ide.ax` prints them), and the warning `W0320` |
| `lifetime.ax` | | `E0711`, and `W0711` in `std` and `lib`: a slice or pointer used after the memory it points into was freed or may have moved, over the checked tree; `effects.ax` tells it what functions do with globals |
| `leaks.ax` | | the warning `W0714`: a local that owns something, and a path that does not release it |
| `races.ax` | | `E0715` and `W0715`: globals, the HTTP handlers' context, and what a pointer given to a thread reaches, that threads use at the same time without the same lock |
| `ide.ax` | | `axiom ide`: answers an editor's questions (diagnostics, hover, definitions, references, rename, completion, signatures, outline, formatting) from the checked tree, with unsaved buffers on stdin |
| `lsp.ax` | | `axiom lsp`: the Language Server Protocol over stdio, answered in-process on a thread per request, with std/ and the files not being edited kept checked for the session (VS Code client in [`tools/editors/vscode`](../../tools/editors/vscode/README.md)) |
| `c/` | | the C front end, `axiom build file.c`: preprocessor, parser, semantic analysis and IR generation for C89 to C23, in the compiler only ([`docs/c.md`](../../docs/c.md), design in [`docs/c-frontend.md`](../../docs/c-frontend.md)) |

## How C idioms map to Axiom

- **NULL.** Pointers are non-nullable in the type system, so a C `NULL` is a pointer
  with address 0: `u.nil.[T]()` makes one and `u.isnil(p)` / `u.notnil(p)` test for it.
  An absent string is a slice with a 0 pointer (`u.nosym()`, `u.isnos(s)`).
- **Strings** are `[]u8`. Every string the compiler creates is followed by a NUL in
  memory, so `.ptr` can go to C. Interned strings (`u.intern`) compare by pointer
  (`u.same`).
- **Enums** are `i32` constants, and `switch` statements are `if`/`else if` chains,
  because `match` patterns must be literals.
- **`printf`**: messages are built with `u.f1` ... `u.f6`, which substitute `%s` only.
  Numbers are converted first (`u.idec`, `u.dec`, `u.udec`, `u.zdec`); `u.ffmt` formats
  one float with `snprintf`.
- **`__int128`** constant folding uses `u.I128`, a two's complement 128-bit integer with
  C's truncating division and wrapping multiplication.
- **`qsort`** is `u.sort`, a stable merge sort, like glibc's `qsort` for these arrays.
- **Processes** use `fork` / `execvp` / `waitpid` instead of `posix_spawn`, whose
  argument structures are platform-specific.
- **Evaluation order.** C leaves the order of function arguments unspecified, and GCC
  evaluates nested builder calls right to left, which decided the order of the emitted
  instructions when the compiler produced the same IR as the bootstrap compiler it was ported from.
  Axiom evaluates left to right, so where the C code nests two instruction-building
  calls in one argument list, the compiler still builds them in the order GCC does. Those places are
  marked with a comment.

## Platform assumptions

- Linux on x86-64 or AArch64, or WebAssembly. The compiler reaches the system only
  through the Axiom host ABI and std (spec §15.2), so natively it is a static
  executable that needs no C library, and it also builds for wasm32:

  ```
  cmd/axiom/build/axiom build cmd/axiom/src/main.ax --target=wasm32 -O2 -o axiom.wasm
  node std/internal/runtime/host.mjs axiom.wasm -- build app.ax --std=std -o app.wasm
  ```

  It produces the same bytes on either host. Where the host cannot fork (node), it
  compiles a program as one unit instead of compiling modules in parallel. It reads
  `/proc/cpuinfo` for `--cpu=native` and `/proc/self/exe` (or, on WebAssembly, its
  module's path) to find std and to key its object cache.
- Programs it builds use only the Linux system call interface and are static, unless
  they link C code or libraries (`-l`, `.c`/`.o` inputs). Those are dynamically linked:
  they use the dynamic loader at its standard path (`/lib64/ld-linux-x86-64.so.2`,
  `/lib/ld-linux-aarch64.so.1`), find `libc.so.6` in the usual library directories, and
  start threads with `pthread_create`.
