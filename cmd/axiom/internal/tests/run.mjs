// cmd/axiom/internal/tests/run.mjs - Axiom test runner.
//
// Directives (in comments anywhere in a test file):
//   // expect: <line>          expected output line (in order)
//   // expect-trap             `run` must trap
//   // expect-error: E0412     compilation must fail with this code (repeatable)
//   // expect-warning: W0710   this warning on this line; with any, the file's
//                              warnings must be exactly those declared
//   // error-lines: exact      the errors are exactly those, each on its comment's line
//   // flags: --overflow=trap  extra compiler flags
//   // wasm-only               skip on the native target
//   // native-only             skip on wasm
//   // linux-only              natively, skip on macOS and Windows targets
//   // x86-64-flags: --cpu=x86-64  extra flags for a native build on an x86-64 host
//   // wasm-flags: --features=+tail-call  extra flags for a WebAssembly build
//   // link: file.c            C source (next to the test) compiled and linked in
//   // header: name.h          generate a C header for the exports (for the C source)
//
// Usage: node cmd/axiom/internal/tests/run.mjs [--native] [--filter=substr] [-O2] [--units=module|program] [-g]
//                                            [--overflow=trap|report] [--list] [--verbose] [--times]
//
// The compiler tested is cmd/axiom/build/axiom (cmd/axiom/bootstrap.sh builds
// it), or $AXIOM.
//
// --list prints the names of the tests that would run; --verbose names the
// tests skipped and why. --overflow=trap or --overflow=report builds the
// Axiom programs and tests (not the C ones, nor those whose own flags name
// a mode) in that overflow mode (spec §7.6); with report, the sites that
// overflowed are collected from every program run (AXIOM_OVERFLOW_LOG: the
// file, default one in the run's temporary directory) and listed at the end. Environment: AXIOM_TEST_JOBS (tests run at a time;
// default the CPUs, 1 is serial); AXIOM_TEST_SKIP_PLATFORM=1 skips what does
// not depend on the target and flags (fmt, macOS, Windows, the wasm32 check
// of cmd/axiom/src), for runs after the first of several configurations;
// AXIOM_UPDATE_DOC=1 rewrites the golden outputs of `axiom doc`.
//
// The C front end's tests (C sources under cmd/axiom/internal/tests/c/, and
// the cases named "C ..."; isCTest) run by default, and are counted as a
// group of their own: the C front end is an experiment (docs/c.md), and a
// release of the language does not wait on it. The exit status is 0 when
// everything passed, 1 when a test of the language failed, and 3 when only
// tests of the C front end did.
//
// The suite is a list of sections (section(...) below): a map from test
// names to functions that return null, a problem (a string), or
// { skip: true, reason }. Sections run their tests one at a time, or `jobs`
// at a time with `parallel`; a section whose `supported` check fails is
// skipped whole, and `note` marks results that were built but not run.
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import os from 'os';
import { Worker } from 'worker_threads';
import { createHost } from '../../../../std/internal/runtime/host.mjs';
import { createSuite, directives, files, hostCpuHas, spawnAsync } from './harness.mjs';
import debugSection from './sections/debug.mjs';
import gpuSection from './sections/gpu.mjs';
import hostSection from './sections/host.mjs';
import lspSection from './sections/lsp.mjs';
import macosSection from './sections/macos.mjs';
import objfmtSection from './sections/objfmt.mjs';
import packagesSection from './sections/packages.mjs';
import windowsSection from './sections/windows.mjs';
import { checkMachO } from './macho.mjs';
import { checkPDB } from './pdb.mjs';
import { checkPE, checkPEFile } from './pe.mjs';
import { loadImage, checkDebug, checkEhFrame, readEhFrame, addrsOfLine, subprogramAt, checkVars, checkAxVars, checkAxWide, checkMacros, checkWasmLocals, readDwarf, frameAt, locList, evalComputed, evalTyped } from './dwarf.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../..');
const compiler = path.resolve(process.env.AXIOM || path.join(root, 'cmd/axiom/build/axiom'));
const argv = process.argv.slice(2);
const native = argv.includes('--native');
// Cross testing: AXIOM_NATIVE_TARGET=aarch64 AXIOM_NATIVE_EXEC="qemu-aarch64 -L /usr/aarch64-linux-gnu"
const nativeTarget = `--target=${process.env.AXIOM_NATIVE_TARGET || 'native'}`;
// Windows (AXIOM_NATIVE_TARGET=x86_64-windows AXIOM_NATIVE_EXEC=wine64) and
// macOS link no C code: cmd/axiom/internal/tests/native_rt.ax replaces cmd/axiom/internal/tests/native_rt.c, and
// tests that call C are skipped.
const defaultNativeTarget = process.env.AXIOM_NATIVE_TARGET || (process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : '');
const noC = /windows|macos|darwin/.test(defaultNativeTarget);
// Build-only (AXIOM_NATIVE_EXEC=none, for a target nothing here can run:
// AXIOM_NATIVE_TARGET=x86_64-macos, aarch64-windows, ...): the sections that
// build programs (option buildOnly) build them and check each executable's
// structure (checkBuilt: macho.mjs, pe.mjs) instead of running it; the
// others are skipped.
const buildOnly = native && process.env.AXIOM_NATIVE_EXEC === 'none';
const buildNote = buildOnly ? 'built and checked, not run' : '';
const execWrap = (buildOnly ? '' : process.env.AXIOM_NATIVE_EXEC || '').split(' ').filter((x) => x);
// Under Wine, the prefix's server and its service processes (services.exe,
// explorer.exe, winedevice.exe, rpcss.exe ...) inherit the standard streams
// of the program that starts them, and keep them: a message of theirs (one
// crashing as the server shuts down, under load) would land in that test's
// output file. Started first here, with no streams, they are no test's
// (the server stays two minutes after its last program).
if (execWrap.length && /^wine/.test(path.basename(execWrap[0]))) {
  const server = path.join(path.dirname(execWrap[0]), 'wineserver');
  if (fs.existsSync(server)) spawnSync(server, ['-p120'], { stdio: 'ignore', timeout: 60000 });
  spawnSync(execWrap[0], ['wineboot'], { stdio: 'ignore', timeout: 120000 });
}
const spawnExe = (exe, args, opts) => execWrap.length ? spawnSync(execWrap[0], [...execWrap.slice(1), exe, ...args], opts) : spawnSync(exe, args, opts);
const filter = (argv.find(a => a.startsWith('--filter=')) || '').slice(9);
const listOnly = argv.includes('--list');
const verbose = argv.includes('--verbose');
const quick = argv.includes('--quick');
const extraFlags = argv.filter(a => /^-O[0-3]$/.test(a) || /^--units=(module|program)$/.test(a) || a === '-g');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-tests-'));
// The C host files native builds link (--link=), for Linux compiled once here
// by the system's C compiler as the compiler would compile them for every
// build (main.ax, cc_compile: cc -c -O2 -fno-omit-frame-pointer), which took
// most of a small native test's time: an object per file, or the source
// itself for another target (the compiler compiles it its own way) or when
// there is no C compiler (each build then reports it).
const hostObjs = new Map();
const hostC = (rel) => {
  const src = path.join(root, rel);
  if (!native || noC || process.env.AXIOM_NATIVE_TARGET || process.platform !== 'linux') return src;
  if (!hostObjs.has(src)) {
    const obj = path.join(tmp, `host-${path.basename(src, '.c')}.o`);
    let made = src;
    for (const cc of ['cc', 'clang', 'gcc']) {
      const r = spawnSync(cc, ['-c', '-O2', '-fno-omit-frame-pointer', src, '-o', obj], { stdio: 'ignore' });
      if (r.error) continue;  // not installed: the next
      if (r.status === 0) made = obj;
      break;
    }
    hostObjs.set(src, made);
  }
  return hostObjs.get(src);
};
// The flags of an Axiom build: the suite's, and its overflow mode unless the
// test's own flags (own) name one.
const overflowFlags = argv.filter((a) => /^--overflow=(wrap|trap|report)$/.test(a));
const axFlags = (own = []) => [...extraFlags, ...(own.some((a) => a.startsWith('--overflow=')) ? [] : overflowFlags)];
const overflowLog = overflowFlags.includes('--overflow=report') ? path.resolve(process.env.AXIOM_OVERFLOW_LOG || path.join(tmp, 'overflow.log')) : null;
if (overflowLog) process.env.AXIOM_OVERFLOW_LOG = overflowLog;
// the temporary directory goes whatever ends the run: the summary, an
// uncaught error, or Ctrl-C
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));
// No build or run may hang the suite: a compile gets five minutes, a program
// two (more when emulated), and an `axiom test` run a minute per test.
const compileTimeout = 300000;
const runTimeout = (process.env.AXIOM_NATIVE_EXEC ? 4 : 1) * 120000;
const jobs = Math.max(1, Number(process.env.AXIOM_TEST_JOBS) || os.availableParallelism());
const skipPlatform = !!process.env.AXIOM_TEST_SKIP_PLATFORM && process.env.AXIOM_TEST_SKIP_PLATFORM !== '0';
// The compiler checks that the optimized IR's instructions come after their
// operands (cmd/axiom/README.md).
process.env.AXIOM_CHECK_IR ??= '1';
// Emulated tests run several times slower, and tests sharing the CPUs
// slower too: give each test a minute.
const testTimeout = ['--timeout=60000'];

const spawnExeAsync = (exe, args, opts) => execWrap.length ? spawnAsync(execWrap[0], [...execWrap.slice(1), exe, ...args], opts) : spawnAsync(exe, args, opts);

async function runWasm(file) {
  // Output from the test print helpers (env) and from fd 1 (std/io) is
  // collected as one text stream, in order; fd 2's is kept for the report.
  let text = '', errText = '';
  let mem;
  const dec = new TextDecoder();
  const line = (s) => { text += s + '\n'; };
  // (a program that ends by calling exit, as a hosted C program does when
  // main returns, ends this run alone: the host's exit throws WasmExit)
  const host = createHost({
    exit: (code) => { throw new WasmExit(code); },
    write: (fd, bytes) => {
      if (fd === 1) {
        text += dec.decode(bytes);
        return bytes.length;
      }
      if (fd === 2) {
        errText += dec.decode(bytes);
        return bytes.length;
      }
      return fs.writeSync(fd, bytes);
    },
  });
  const env = {
    print_i64: x => line(String(x)),
    print_u64: x => line(String(BigInt.asUintN(64, x))),
    print_f64: x => line(String(x)),
    print_str: (p, n) => line(dec.decode(new Uint8Array(mem.buffer, Number(p), Number(n)))),  // (BigInts on wasm64)
    print_bool: b => line(b ? 'true' : 'false'),
  };
  const instance = host.instantiate(fs.readFileSync(file), { env });
  mem = instance.exports.memory || host.memory();
  const lines = () => { const o = text.split('\n'); if (o[o.length - 1] === '') o.pop(); return o; };
  try {
    (instance.exports.run || instance.exports.main)();
    return { out: lines(), trapped: false, stderr: errText };
  } catch (e) {
    if (e instanceof WasmExit) return { out: lines(), trapped: false, stderr: errText };
    if (e instanceof WebAssembly.RuntimeError || e instanceof RangeError) return { out: lines(), trapped: true, msg: e.message, stderr: errText };
    throw e;
  } finally {
    host.close();
  }
}

class WasmExit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

// A PE file's sections and data directories, for the checks below.
function peLayout(b) {
  const pe = b.readUInt32LE(0x3c), nsec = b.readUInt16LE(pe + 6), optSize = b.readUInt16LE(pe + 20);
  const opt = pe + 24, secs = [];
  for (let i = 0; i < nsec; i++) {
    const o = opt + optSize + i * 40;
    secs.push({ va: b.readUInt32LE(o + 12), vsize: b.readUInt32LE(o + 8), raw: b.readUInt32LE(o + 20) });
  }
  const off = (rva) => { const s = secs.find((x) => rva >= x.va && rva < x.va + x.vsize); return s ? s.raw + (rva - s.va) : -1; };
  const dir = (k) => ({ rva: b.readUInt32LE(opt + 112 + k * 8), size: b.readUInt32LE(opt + 112 + k * 8 + 4) });
  return { off, dir };
}

// The names a PE file imports, by DLL.
function peImports(b) {
  const { off, dir } = peLayout(b);
  const cstr = (o) => b.subarray(o, b.indexOf(0, o)).toString();
  const res = {};
  for (let d = off(dir(1).rva); b.readUInt32LE(d + 12) !== 0; d += 20) {
    const names = res[cstr(off(b.readUInt32LE(d + 12)))] = [];
    for (let t = off(b.readUInt32LE(d)); ; t += 8) {
      const e = Number(b.readBigUInt64LE(t));
      if (!e) break;
      names.push(cstr(off(e) + 2));
    }
  }
  return res;
}

// The unwind information of the functions with a frame register in a PE
// file (those whose stack pointer moves: a variable length array): every
// register they save must be restored relative to the frame register, not
// to rsp (Windows x64 unwinding: x64emit.ax, dyn_unwind_info). A problem, or
// null; it is one if there is no such function.
function checkDynUnwind(b) {
  const { off, dir } = peLayout(b);
  const ex = dir(3);
  let found = 0;
  for (let e = off(ex.rva); e < off(ex.rva) + ex.size; e += 12) {
    const u = off(b.readUInt32LE(e + 8));
    const n = b[u + 2], fr = b[u + 3] & 15, fo = b[u + 3] >> 4;
    // (a chained entry: the code after a sibling call's jump, whose first entry is checked)
    if (!fr || (b[u] >> 3) & 4) continue;
    found++;
    if (fr !== 5) return `frame register ${fr}, not rbp`;
    const codes = [];
    for (let j = 0; j < n;) {
      const at = b[u + 4 + 2 * j], op = b[u + 5 + 2 * j] & 15, info = b[u + 5 + 2 * j] >> 4;
      const size = op === 5 || op === 9 ? 3 : (op === 4 || op === 8 || op === 1 ? 2 : 1);
      const val = size === 3 ? b.readUInt32LE(u + 6 + 2 * j) : (size === 2 ? b.readUInt16LE(u + 6 + 2 * j) : 0);
      codes.push({ at, op, info, val });
      j += size;
    }
    for (let k = 1; k < codes.length; k++) if (codes[k].at > codes[k - 1].at) return 'unwind codes out of order';
    const setfp = codes.findIndex((c) => c.op === 3);
    if (setfp < 0) return 'no UWOP_SET_FPREG';
    // before it in the list (applied first): only saves relative to the frame base
    for (const c of codes.slice(0, setfp)) {
      if (c.op !== 5 && c.op !== 9) return `unwind code ${c.op} before UWOP_SET_FPREG (relative to rsp)`;
      if (c.val + (c.op === 9 ? 16 : 8) > 16 * fo) return 'a saved register above the frame register';
    }
    const rest = codes.slice(setfp + 1);
    const last = rest[rest.length - 1];
    if (!last || last.op !== 0 || last.info !== 5) return 'the last unwind code is not the push of rbp';
    const lift = rest.slice(0, -1).reduce((s, c) => s + (c.op === 2 ? (c.info + 1) * 8 : c.op === 1 && c.info === 0 ? c.val * 8 : 1e9), 0);
    if (lift !== 16 * fo) return `rsp is lifted by ${lift} to rbp, not ${16 * fo}`;
  }
  return found ? null : 'no function with a frame register';
}

// A build-only run's check of an executable for the native target: its
// structure (Mach-O or PE, with its PDB) as the system's loader would see
// it; null when it is sound.
function checkBuilt(exe) {
  const t = process.env.AXIOM_NATIVE_TARGET || '';
  let errs = [];
  if (/macos|darwin/.test(t)) errs = checkMachO(fs.readFileSync(exe), { x86_64: /x86_64/.test(t) }).errs;
  else if (/windows/.test(t)) errs = checkPEFile(exe, { arm64: /aarch64/.test(t) }).errs;
  else if (fs.readFileSync(exe).readUInt32BE(0) !== 0x7f454c46) errs = ['not an ELF file'];
  return errs.length ? `the executable: ${errs.join('\n')}` : null;
}

// Before a Windows executable runs (under Wine, say): checkBuilt's checks,
// the x64 and ARM64 unwind information of every function included
// (pe.mjs), and no import of the system's C library (msvcrt.dll, the
// universal C runtime): programs use the compiler's own (docs/c.md).
// null when it is sound.
function checkWindowsExe(exe) {
  if (!/windows/.test(process.env.AXIOM_NATIVE_TARGET || '')) return null;
  const r = checkPEFile(exe, { arm64: /aarch64/.test(process.env.AXIOM_NATIVE_TARGET) });
  const crt = (r.imports || []).filter((x) => /^(msvcrt|ucrtbase|api-ms-win-crt-[a-z-]+-l1-1-0)\.dll:/i.test(x));
  const errs = [...r.errs, ...(crt.length ? [`imports from the system's C library: ${crt.join(' ')}`] : [])];
  return errs.length ? `the executable: ${errs.join('\n')}` : null;
}

async function runNative(exe) {
  const bad = checkWindowsExe(exe);
  if (bad) return { out: [], trapped: true, msg: bad };
  const r = await spawnExeAsync(exe, [], { encoding: 'utf8', timeout: runTimeout });
  if (r.error && r.error.code === 'ETIMEDOUT') return { out: [], trapped: true, msg: `timed out after ${runTimeout / 1000} s` };
  const out = r.stdout.split('\n');
  if (out[out.length - 1] === '') out.pop();
  return { out, trapped: r.status !== 0, msg: r.signal || `exit ${r.status}`, status: r.status, stderr: r.stderr || '' };
}

console.log(`compiler ${path.relative(root, compiler)}, ${native ? `native (${nativeTarget || 'this machine'}${execWrap.length ? `, run with ${execWrap.join(' ')}` : ''})` : 'wasm32'}${axFlags().length ? `, ${axFlags().join(' ')}` : ''}, ${jobs} jobs`);
const { section, byFile, summary } = createSuite({ root, filter, listOnly, verbose, buildOnly, quick, jobs, allTimes: argv.includes('--times') });
const hostRun = (out) => (native ? spawnExe(out, [], { encoding: 'utf8' })
  : spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8' }));
const targetFlags = native ? [nativeTarget] : [];

// Run-and-compare programs and expected compile errors. Each test builds in
// a directory of its own (run/ and errors/ share names).
await section('', byFile([...files(path.join(root, 'cmd/axiom/internal/tests/run')), ...files(path.join(root, 'cmd/axiom/internal/tests/errors'))], '', async (f) => {
  const src = fs.readFileSync(f, 'utf8');
  const d = directives(src);
  if ((native && d.wasmOnly) || (!native && d.nativeOnly)) return { skip: true, reason: native ? 'wasm only' : 'native only' };
  if (native && d.linuxOnly && noC) return { skip: true, reason: 'Linux targets only' };
  if (native && noC && (d.links.length || /extern "C"/.test(src))) return { skip: true, reason: 'links C code' };
  const dir = path.join(tmp, path.basename(path.dirname(f)) + '-' + path.basename(f, '.ax'));
  fs.mkdirSync(dir);
  const out = path.join(dir, path.basename(f, '.ax') + (native ? '' : '.wasm'));
  const args = ['build', f, '--format=agent-json', '-o', out, ...d.flags, ...axFlags(d.flags)];
  if (native) args.push(nativeTarget, `--link=${noC ? path.join(root, 'cmd/axiom/internal/tests/native_rt.ax') : hostC('cmd/axiom/internal/tests/native_rt.c')}`);
  if (native && process.arch === 'x64' && !process.env.AXIOM_NATIVE_TARGET) args.push(...d.x64Flags);
  if (!native) args.push(...d.wasmFlags);
  for (const l of d.links) args.push(`--link=${path.join(path.dirname(f), l)}`);
  if (d.header) args.push(`--emit-header=${path.join(dir, d.header)}`);
  const c = await spawnAsync(compiler, args, { encoding: 'utf8', timeout: compileTimeout });
  let json = null;
  try { json = JSON.parse(c.stdout); } catch { json = null; }
  if (c.error && c.error.code === 'ETIMEDOUT') return `the compiler did not finish in ${compileTimeout / 1000} s`;
  if (d.errors.length) {
    const codes = json ? json.diagnostics.filter(x => x.severity === 'error').map(x => x.code) : [];
    if (c.status === 0) return `expected errors ${d.errors.join(', ')}, but compilation succeeded`;
    for (const e of d.errors) if (!codes.includes(e)) return `expected ${e}, got [${codes.join(', ')}]:\n${c.stdout}${c.stderr}`;
    if (d.errorLines) {
      const want = src.split('\n').flatMap((l, i) => { const m = l.match(/\/\/ expect-error: (E\d+)/); return m ? [`${m[1]} at line ${i + 1}`] : []; });
      const got = json.diagnostics.filter((x) => x.severity === 'error').map((x) => `${x.code} at line ${x.span.start_line}`);
      const only = (a, b) => a.filter((x) => !b.includes(x)).join(', ');
      if (only(want, got) || only(got, want)) return `errors missing: [${only(want, got)}], not expected: [${only(got, want)}]`;
    }
    return null;
  }
  if (c.status !== 0) return `compilation failed:\n${c.stdout}${c.stderr}`;
  if (d.warnings.length) {
    const got = (json ? json.diagnostics : []).filter((x) => x.severity === 'warning' && path.resolve(x.file) === f)
      .map((x) => `${x.code} at line ${x.span.start_line}`);
    if (got.sort().join(', ') !== [...d.warnings].sort().join(', ')) return `expected warnings [${d.warnings.join(', ')}], got [${got.join(', ')}]`;
  }
  if (buildOnly) return checkBuilt(out);
  const r = native ? await runNative(out) : await runWasm(out);
  let problem = null;
  if (d.trap && !r.trapped) problem = 'expected a trap, but run completed';
  if (!d.trap && r.trapped) problem = `unexpected trap: ${r.msg}`;
  const want = d.expect.join('\n'), got = r.out.join('\n');
  if (!problem && want !== got) problem = `output mismatch\n--- expected\n${want}\n--- got\n${got}`;
  return { problem, stderr: r.stderr };
}), { parallel: true, buildOnly: true, note: buildNote });

// The modules of std and lib that say `@borrows;` keep the borrowing rules
// (spec §12.10), which are checked only in the program's own modules.
const borrowing = ['std', 'lib'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => path.join(root, d, f)))
  .filter((f) => f.endsWith('.ax') && /^@borrows;$/m.test(fs.readFileSync(f, 'utf8'))).sort();
const macosOnly = new Set(['graphics/gpu', 'graphics/metal', 'graphics/quartz', 'os/cocoa', 'os/gamecontroller', 'os/gamepad', 'os/objc', 'os/window']
  .map((m) => path.join('lib', `${m}.ax`)));
await section('', byFile(borrowing, 'borrows', async (f) => {
  // (the bindings of macOS's frameworks, and lib/graphics/gpu over them, are for 64-bit targets only)
  const target = macosOnly.has(path.relative(root, f)) ? ['--target=aarch64-macos'] : [];
  const c = await spawnAsync(compiler, ['check', f, ...target, '--format=agent-json'], { encoding: 'utf8', timeout: compileTimeout });
  let diags = null;
  try { diags = JSON.parse(c.stdout).diagnostics.filter((x) => x.severity === 'error'); } catch { /* reported below */ }
  if (c.status === 0 && diags && !diags.length) return null;
  return diags ? diags.map((x) => `${x.code} ${x.span.start_line}:${x.span.start_col} ${x.message}`).join('\n  ') : `the check failed:\n${c.stdout}${c.stderr}`;
}), { parallel: true, supported: () => (native ? 'checked by the run without --native' : null) });

// Idioms from other languages (errors/idioms/): each file is one mistake, and
// costs exactly one error, with the code its `// expect-error:` names.
const idiomDir = path.join(root, 'cmd/axiom/internal/tests/errors/idioms');
const idiomFiles = fs.existsSync(idiomDir) ? files(idiomDir) : [];
const checkJson = async (f) => {
  const c = await spawnAsync(compiler, ['check', f, '--format=agent-json'], { encoding: 'utf8', timeout: compileTimeout });
  try { return { status: c.status, diags: JSON.parse(c.stdout).diagnostics }; } catch { return { status: c.status, diags: null, out: c.stdout + c.stderr }; }
};
const onlyWasm = () => (native ? 'checked by the run without --native' : null);

await section('', byFile(idiomFiles, 'one error', async (f) => {
  const want = directives(fs.readFileSync(f, 'utf8')).errors;
  if (want.length !== 1) return 'the file must name exactly one expected error';
  const r = await checkJson(f);
  if (!r.diags) return `no diagnostics:\n${r.out}`;
  const got = r.diags.filter((x) => x.severity === 'error');
  const show = () => got.map((x) => `${x.code} ${x.span.start_line}:${x.span.start_col} ${x.message}`).join('\n  ');
  return got.length === 1 && got[0].code === want[0] ? null : `expected one ${want[0]}, got ${got.length}:\n  ${show()}`;
}), { parallel: true, supported: onlyWasm });

// Machine fixes (spec §16.2): applying the edits of each fix marked
// `machine`, alone, to a file of the errors suite yields a program without
// that diagnostic (none with its code where it was), and with no more errors
// than before. The fixed file is checked in a copy of its directory (links to
// the other files) inside a copy of the directory above, so that relative
// imports resolve as before; the copies are under cmd/axiom/build/ (ignored
// by git), where the tests' internal modules may still be imported (§4.1).
const fixDir = path.join(root, 'cmd/axiom/build', path.basename(tmp) + '-machine-fixes');
process.on('exit', () => fs.rmSync(fixDir, { recursive: true, force: true }));
let fixCopies = 0;
const applyFix = (f, fx) => {
  const src = fs.readFileSync(f);
  const edits = [...fx.edits].sort((a, b) => a.start_byte - b.start_byte);
  const out = [];
  let at = 0;
  for (const e of edits) {
    if (e.start_byte < at) return { problem: 'overlapping edits' };
    out.push(src.subarray(at, e.start_byte), Buffer.from(e.replacement, 'utf8'));
    at = e.end_byte;
  }
  out.push(src.subarray(at));
  // where an original byte offset can be in the fixed text (inside a
  // replaced range: its start; at an insertion: before or after it)
  const places = (b) => {
    let delta = 0;
    for (const e of edits) {
      const n = Buffer.byteLength(e.replacement, 'utf8');
      if (b < e.start_byte) break;
      if (b === e.start_byte && e.end_byte === e.start_byte) return [b + delta, b + delta + n];
      if (b < e.end_byte) return [e.start_byte + delta];
      delta += n - (e.end_byte - e.start_byte);
    }
    return [b + delta];
  };
  const here = path.dirname(f), up = path.dirname(here);
  const top = path.join(fixDir, String(fixCopies++)), dir = path.join(top, path.basename(here));
  fs.mkdirSync(dir, { recursive: true });
  for (const n of fs.readdirSync(up)) if (n !== path.basename(here)) fs.symlinkSync(path.join(up, n), path.join(top, n));
  for (const n of fs.readdirSync(here)) if (n !== path.basename(f)) fs.symlinkSync(path.join(here, n), path.join(dir, n));
  const g = path.join(dir, path.basename(f));
  fs.writeFileSync(g, Buffer.concat(out));
  return { file: g, places };
};
await section('', byFile([...files(path.join(root, 'cmd/axiom/internal/tests/errors')), ...idiomFiles], 'machine fixes', async (f) => {
  const r = await checkJson(f);
  if (!r.diags) return null;  // (a file the check cannot read: its build case reports it)
  const before = r.diags.filter((x) => x.severity === 'error').length;
  const problems = [];
  for (const d of r.diags) {
    for (const fx of d.fixes) {
      if (fx.applicability !== 'machine') continue;
      const what = `${d.code} at ${d.span.start_line}:${d.span.start_col} ("${fx.description}")`;
      if (fx.edits.some((e) => path.resolve(e.file) !== f)) { problems.push(`${what}: an edit in another file`); continue; }
      const a = applyFix(f, fx);
      if (a.problem) { problems.push(`${what}: ${a.problem}`); continue; }
      const r2 = await checkJson(a.file);
      if (!r2.diags) { problems.push(`${what}: no diagnostics from the fixed program:\n${r2.out}`); continue; }
      const at = a.places(d.span.start_byte);
      if (r2.diags.some((x) => x.code === d.code && at.includes(x.span.start_byte))) problems.push(`${what}: still reported after the fix`);
      const after = r2.diags.filter((x) => x.severity === 'error');
      if (after.length > before) problems.push(`${what}: the fix adds errors: ${after.map((x) => `${x.code} ${x.span.start_line}:${x.span.start_col}`).join(', ')}`);
    }
  }
  return problems.length ? problems.join('\n') : null;
}), { parallel: true, supported: onlyWasm });

// The C preprocessor (docs/c-frontend.md): each cmd/axiom/internal/tests/c/pp/*.c
// is preprocessed (--emit=c-pp) with its /* flags: */; the output must be
// the .pp file next to it, or the build must fail with each
// /* expect-error: C1xxx */ code. /* expect-warning: C4xxx */ codes must be
// reported. __DATE__ and __TIME__ are fixed (SOURCE_DATE_EPOCH).
const cDir = path.join(root, 'cmd/axiom/internal/tests/c/pp');
const cFiles = fs.existsSync(cDir) ? fs.readdirSync(cDir).filter((f) => f.endsWith('.c')).sort().map((f) => path.join(cDir, f)) : [];
await section('', byFile(cFiles, '[c-pp]', async (f) => {
  const src = fs.readFileSync(f, 'utf8');
  const flags = [...src.matchAll(/\/\* flags: (.*?) \*\//g)].flatMap((m) => m[1].trim().split(/\s+/));
  const errors = [...src.matchAll(/\/\* expect-error: (C\d+) \*\//g)].map((m) => m[1]);
  const warnings = [...src.matchAll(/\/\* expect-warning: (C\d+) \*\//g)].map((m) => m[1]);
  const env = { ...process.env, SOURCE_DATE_EPOCH: '1700000000' };
  const c = await spawnAsync(compiler, ['build', path.basename(f), '--emit=c-pp', ...flags],
    { encoding: 'utf8', timeout: compileTimeout, cwd: cDir, env });
  if (c.error && c.error.code === 'ETIMEDOUT') return `the compiler did not finish in ${compileTimeout / 1000} s`;
  const codes = (sev) => [...c.stderr.matchAll(new RegExp(`: ${sev}\\[(C\\d+)\\]`, 'g'))].map((m) => m[1]);
  for (const w of warnings) if (!codes('warning').includes(w)) return `expected warning ${w}, got [${codes('warning').join(', ')}]`;
  if (errors.length) {
    if (c.status === 0) return `expected errors ${errors.join(', ')}, but preprocessing succeeded`;
    if (c.status !== 1) return `the compiler failed (status ${c.status}, signal ${c.signal}):\n${c.stderr}`;
    for (const e of errors) if (!codes('error').includes(e)) return `expected ${e}, got [${codes('error').join(', ')}]:\n${c.stderr}`;
    return null;
  }
  if (c.status !== 0) return `preprocessing failed:\n${c.stdout}${c.stderr}`;
  const want = fs.readFileSync(f.replace(/\.c$/, '.pp'), 'utf8');
  return want === c.stdout ? null : `output mismatch\n--- expected\n${want}--- got\n${c.stdout}`;
}), { parallel: true, slow: true });

// C programs (docs/c-frontend.md): each cmd/axiom/internal/tests/c/run/*.c is
// built (for wasm32, or with --native for this machine, at the suite's
// optimization level) with its /* flags: */ and run; its output must be its
// /* expect: */ lines, or the build must fail with each /* expect-error: C3xxx */
// code; it must warn with each /* expect-warning: C4xxx */ code. The tests
// print through host.h (next to run/); natively its functions are
// c/host_native.c's, compiled by the system's C compiler, or for Windows and
// macOS c/host_c.c's, a second translation unit over the platform's C library
// (tests marked /* linux-only */ need the former; /* not-windows */ ones are
// skipped for a Windows target, /* macos-only */ ones run only for a macOS
// one, /* x86-64-only */ ones run only natively for x86-64, /* aarch64-only */ ones for AArch64; /* wasm-flags: */ are more flags for
// a WebAssembly build). /* units: a.c */ names more
// translation units, next to the test (c/run/abi/). AXIOM_C_TARGET=wasm64
// builds them for wasm64 instead of wasm32. A test marked /* check-only */ is
// only checked (axiom check, with its own --target), not built or run; one
// marked /* expect-trap */ must trap.
// The larger programs of c/prog/ are built and run the same way ([c-prog]).
const cRunDir = path.join(root, 'cmd/axiom/internal/tests/c/run');
const cFilesIn = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.c')).sort().map((f) => path.join(dir, f)) : [];
const cRunFiles = cFilesIn(cRunDir);
const cRunTest = async (f) => {
  const src = fs.readFileSync(f, 'utf8');
  if (native && noC && /\/\* linux-only \*\//.test(src)) return { skip: true, reason: 'links C code' };
  const flags = [...src.matchAll(/\/\* flags: (.*?) \*\//g)].flatMap((m) => m[1].trim().split(/\s+/));
  // (/* wasm-flags: ... */: more flags for a WebAssembly build)
  if (!native) flags.push(...[...src.matchAll(/\/\* wasm-flags: (.*?) \*\//g)].flatMap((m) => m[1].trim().split(/\s+/)));
  // (/* units: a.c b.c */: more translation units, next to the test)
  flags.push(...[...src.matchAll(/\/\* units: (.*?) \*\//g)].flatMap((m) => m[1].trim().split(/\s+/)).map((u) => path.join(path.dirname(f), u)));
  const errors = [...src.matchAll(/\/\* expect-error: (C\d+) \*\//g)].map((m) => m[1]);
  const warnings = [...src.matchAll(/\/\* expect-warning: (C\d+) \*\//g)].map((m) => m[1]);
  const expect = [...src.matchAll(/^\/\* expect: ?(.*?) \*\/$/gm)].map((m) => m[1]);
  if ((native && /\/\* wasm-only \*\//.test(src)) || (!native && /\/\* native-only \*\//.test(src))) return { skip: true, reason: native ? 'wasm only' : 'native only' };
  // (/* not-windows */: a rule of the other ABIs, whose Windows counterpart is another test)
  if (native && /windows/.test(process.env.AXIOM_NATIVE_TARGET || '') && /\/\* not-windows \*\//.test(src)) return { skip: true, reason: 'not for Windows' };
  // (/* x86-64-only */: natively for an x86-64 target only: the processor's intrinsics)
  if (/\/\* x86-64-only \*\//.test(src) && !(native && (/x86_64/.test(process.env.AXIOM_NATIVE_TARGET || '') || (!process.env.AXIOM_NATIVE_TARGET && process.arch === 'x64')))) return { skip: true, reason: 'x86-64 only' };
  // (/* aarch64-only */: natively for an AArch64 target only)
  if (/\/\* aarch64-only \*\//.test(src) && !(native && (/aarch64/.test(process.env.AXIOM_NATIVE_TARGET || '') || (!process.env.AXIOM_NATIVE_TARGET && process.arch === 'arm64')))) return { skip: true, reason: 'AArch64 only' };
  // (/* windows-only */: natively for Windows targets only)
  if (/\/\* windows-only \*\//.test(src) && !(native && /windows/.test(process.env.AXIOM_NATIVE_TARGET || ''))) return { skip: true, reason: 'Windows only' };
  // (/* macos-only */: natively for macOS targets only, as the platform's own forms)
  if (/\/\* macos-only \*\//.test(src) && !(native && /macos|darwin/.test(process.env.AXIOM_NATIVE_TARGET || (process.platform === 'darwin' ? 'macos' : '')))) return { skip: true, reason: 'macOS only' };
  // (/* requires-cpu: avx512f ... */: the program executes those extensions'
  // instructions itself, in asm the compiler cannot check: built always, run
  // only where this processor has them)
  const needCpu = [...src.matchAll(/\/\* requires-cpu: (.*?) \*\//g)].flatMap((m) => m[1].trim().split(/\s+/));
  const missingCpu = native && !buildOnly ? needCpu.filter((x) => !hostCpuHas(x)) : [];
  const out = path.join(tmp, `c-${path.basename(f, '.c')}${native ? '' : '.wasm'}`);
  if (/\/\* check-only \*\//.test(src)) {
    const c = await spawnAsync(compiler, ['check', f, `-I${path.join(root, 'cmd/axiom/internal/tests/c')}`, ...flags], { encoding: 'utf8', timeout: compileTimeout });
    return c.status === 0 ? null : `the check failed:\n${c.stdout}${c.stderr}`;
  }
  // (--units is for Axiom code: the suite run with it builds the C tests as always)
  // (a test's own optimization level wins over the suite's: tail_calls_deep.c
  // needs -O2's sibling calls)
  const pinnedO = flags.some((x) => /^-O[0-3]$/.test(x));
  const args = ['build', f, '--format=agent-json', `-I${path.join(root, 'cmd/axiom/internal/tests/c')}`, '-o', out, ...flags,
    ...extraFlags.filter((a) => !a.startsWith('--units=') && !(pinnedO && /^-O[0-3]$/.test(a)))];
  // (an expected error of an explicit --target's rules: checked for that target)
  const pinned = errors.length && flags.some((x) => x.startsWith('--target='));
  if (native && noC && !pinned) args.push(nativeTarget, path.join(root, 'cmd/axiom/internal/tests/c/host_c.c'));
  // (host_native.c is the system C library's client: the program links that
  // library, not the compiler's, whose names would take the place of its)
  else if (native && !pinned) args.push(nativeTarget, `--link=${hostC('cmd/axiom/internal/tests/c/host_native.c')}`, '--c-freestanding');
  else if (process.env.AXIOM_C_TARGET && !flags.some((x) => x.startsWith('--target='))) args.push(`--target=${process.env.AXIOM_C_TARGET}`);
  const c = await spawnAsync(compiler, args, { encoding: 'utf8', timeout: compileTimeout });
  if (c.error && c.error.code === 'ETIMEDOUT') return `the compiler did not finish in ${compileTimeout / 1000} s`;
  let json = null;
  try { json = JSON.parse(c.stdout); } catch { json = null; }
  if (errors.length) {
    const codes = json ? json.diagnostics.filter((x) => x.severity === 'error').map((x) => x.code) : [];
    if (c.status === 0) return `expected errors ${errors.join(', ')}, but compilation succeeded`;
    for (const e of errors) if (!codes.includes(e)) return `expected ${e}, got [${codes.join(', ')}]:\n${c.stdout}${c.stderr}`;
    return null;
  }
  if (c.status !== 0) return `compilation failed:\n${c.stdout}${c.stderr}`;
  const wcodes = json ? json.diagnostics.filter((x) => x.severity === 'warning').map((x) => x.code) : [];
  for (const w of warnings) if (!wcodes.includes(w)) return `expected warning ${w}, got [${wcodes.join(', ')}]`;
  if (buildOnly) return checkBuilt(out);
  if (missingCpu.length) return { skip: true, reason: `built; this processor lacks ${missingCpu.join(', ')}` };
  const r = native ? await runNative(out) : await runWasm(out);
  if (native && r.status === 1 && /^axiom: this program was built for processors with extensions this one lacks\b/m.test(r.stderr || '')) {
    return { skip: true, reason: 'CPU lacks required extensions' };
  }
  // (/* expect-trap */: the program must trap)
  const trap = /\/\* expect-trap \*\//.test(src);
  let problem = r.trapped ? (trap ? null : `unexpected trap: ${r.msg}`) : (trap ? 'expected a trap, but the program completed' : null);
  // (the C library of Windows writes lines ending in \r\n)
  const want = expect.join('\n'), got = r.out.map((l) => l.replace(/\r$/, '')).join('\n');
  if (!problem && want !== got) problem = `output mismatch\n--- expected\n${want}\n--- got\n${got}`;
  return { problem, stderr: r.stderr };
};
await section('', byFile(cRunFiles, '[c]', cRunTest), { parallel: true, buildOnly: true, note: buildNote, slow: true });
await section('', byFile(cFilesIn(path.join(root, 'cmd/axiom/internal/tests/c/prog')), '[c-prog]', cRunTest), { parallel: true, buildOnly: true, note: buildNote, slow: true });

// C and Axiom in one program (docs/c.md): each directory of
// cmd/axiom/internal/tests/c/mix/ is a test. Its main.ax (an Axiom program
// with C units) or main.c (a C program with Axiom modules) is built with the
// directory's other .c files (and, for main.c, its .ax files), sorted, then
// those its `uses:` directive names, at the suite's optimization level for
// wasm32 (AXIOM_C_TARGET=wasm64: wasm64) or with --native for the machine,
// with no system C compiler or library: the tests print through
// c/mix/print.ax. Directives of the main file, in // or /* */ comments:
// expect: <line>, expect-error: <code> (the build fails with it),
// expect-stderr: <text> (with expect-error: the compiler's stderr has it),
// expect-status: <n> (the exit status; default 0), flags:, uses: <files>,
// wasm-only, native-only, linux-only (natively, Linux only), windows-only
// (AXIOM_NATIVE_TARGET=x86_64-windows), x86-64-only (not for an AArch64 target),
// axiom-test and axiom-profile (the program is run with that command, whose
// report must have the expect-report: lines). Programs run in
// a process of their own (on WebAssembly with the node host): they may exit.
const cMixDir = path.join(root, 'cmd/axiom/internal/tests/c/mix');
const cMixDirs = fs.existsSync(cMixDir) ? fs.readdirSync(cMixDir).filter((n) => fs.statSync(path.join(cMixDir, n)).isDirectory()).sort().map((n) => path.join(cMixDir, n)) : [];
const cMixTest = async (dir) => {
  const axMain = fs.existsSync(path.join(dir, 'main.ax'));
  const main = path.join(dir, axMain ? 'main.ax' : 'main.c');
  const src = fs.readFileSync(main, 'utf8');
  const dv = (name) => [...src.matchAll(new RegExp(`(?:// |/\\* )${name}: ?(.*?)(?: \\*/)?$`, 'gm'))].map((m) => m[1]);
  const has = (name) => new RegExp(`(?:// |/\\* )${name}\\b`, 'm').test(src);
  if ((native && has('wasm-only')) || (!native && has('native-only'))) return { skip: true, reason: native ? 'wasm only' : 'native only' };
  if (native && has('linux-only') && (noC || process.platform !== 'linux')) return { skip: true, reason: 'Linux only' };
  if (!native && has('linux-only')) return { skip: true, reason: 'Linux only' };
  if (has('windows-only') && !(native && /windows/.test(process.env.AXIOM_NATIVE_TARGET || ''))) return { skip: true, reason: 'Windows only' };
  // (the node host's CLI does not run std/io programs for wasm64)
  if (!native && process.env.AXIOM_C_TARGET === 'wasm64') return { skip: true, reason: 'wasm32 only' };
  if (has('x86-64-only') && native && (/aarch64/.test(process.env.AXIOM_NATIVE_TARGET || '') || (!process.env.AXIOM_NATIVE_TARGET && process.arch !== 'x64'))) return { skip: true, reason: 'x86-64 only' };
  const others = fs.readdirSync(dir).filter((n) => n !== path.basename(main) && (n.endsWith('.c') || n.endsWith('.s') || n.endsWith('.S') || (!axMain && n.endsWith('.ax')))).sort().map((n) => path.join(dir, n));
  const uses = dv('uses').flatMap((x) => x.trim().split(/\s+/)).map((x) => path.resolve(dir, x));
  const flags = dv('flags').flatMap((x) => x.trim().split(/\s+/));
  const errors = dv('expect-error'), want = dv('expect').join('\n');
  const status = has('expect-status') ? Number(dv('expect-status')[0]) : 0;
  const out = path.join(tmp, `mix-${path.basename(dir)}${native ? '' : '.wasm'}`);
  if (has('axiom-test') || has('axiom-profile')) {
    // (axiom test or axiom profile of the program: its report must have
    // the expect-report: lines)
    if (buildOnly) return { skip: true, reason: 'runs the program' };
    const cmd = has('axiom-test') ? ['test', '--show-output'] : ['profile'];
    const targs = [...cmd, main, ...others, ...uses, ...flags, ...(native ? [nativeTarget] : [])];
    const c = await spawnAsync(compiler, targs, { encoding: 'utf8', timeout: compileTimeout + runTimeout, cwd: tmp });
    if (c.status !== 0) return `axiom ${cmd[0]} failed (status ${c.status}):\n${c.stdout}${c.stderr}`;
    for (const t of dv('expect-report')) if (!(c.stdout + c.stderr).includes(t)) return `no '${t}' in the report:\n${c.stdout}${c.stderr}`;
    return null;
  }
  const args = ['build', main, ...others, ...uses, '--format=agent-json', '-o', out, ...flags, ...(axMain ? axFlags(flags) : extraFlags).filter((a) => !a.startsWith('--units='))];
  if (native) args.push(nativeTarget);
  else if (process.env.AXIOM_C_TARGET) args.push(`--target=${process.env.AXIOM_C_TARGET}`);
  const c = await spawnAsync(compiler, args, { encoding: 'utf8', timeout: compileTimeout });
  if (c.error && c.error.code === 'ETIMEDOUT') return `the compiler did not finish in ${compileTimeout / 1000} s`;
  if (errors.length) {
    let codes = [];
    try { codes = JSON.parse(c.stdout).diagnostics.filter((x) => x.severity === 'error').map((x) => x.code); } catch { codes = []; }
    if (c.status === 0) return `expected errors ${errors.join(', ')}, but the build succeeded`;
    for (const e of errors) if (!codes.includes(e)) return `expected ${e}, got [${codes.join(', ')}]:\n${c.stdout}${c.stderr}`;
    for (const t of dv('expect-stderr')) if (!c.stderr.includes(t)) return `no '${t}' in the compiler's stderr:\n${c.stderr}`;
    return null;
  }
  if (c.status !== 0) return `compilation failed:\n${c.stdout}${c.stderr}`;
  if (buildOnly) return checkBuilt(out);
  { const bad = checkWindowsExe(out); if (bad) return bad; }
  const r = native ? await spawnExeAsync(out, [], { encoding: 'utf8', timeout: runTimeout })
    : await spawnAsync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8', timeout: runTimeout });
  if (r.error && r.error.code === 'ETIMEDOUT') return `timed out after ${runTimeout / 1000} s`;
  const got = r.stdout.split('\n').map((l) => l.replace(/\r$/, ''));
  if (got[got.length - 1] === '') got.pop();
  if (r.status !== status) return { problem: `exit status ${r.status} (signal ${r.signal}), expected ${status}; output:\n${got.join('\n')}`, stderr: r.stderr };
  return { problem: want === got.join('\n') ? null : `output mismatch\n--- expected\n${want}\n--- got\n${got.join('\n')}`, stderr: r.stderr };
};
await section('', byFile(cMixDirs, '[c-mix]', cMixTest), { parallel: true, buildOnly: true, note: buildNote, slow: true });

// Linking with the objects, archives and shared libraries of the platform's
// toolchain, and with the compiler's own objects (docs/c.md, "Objects and
// libraries"): each directory of cmd/axiom/internal/tests/c/link/ is a
// test, natively on Linux (x86-64, or AArch64 with AXIOM_NATIVE_TARGET=
// aarch64) where the system's C compiler for the target is installed. Its
// files: main.c or main.ax, built by the compiler with the others; sys_*.c
// (and sys_*.cpp: the system's C++ compiler, -fno-exceptions -fno-rtti, or
// with cxx-exceptions -fexceptions -frtti and the program linked with the
// shared C++ runtime library; for another processor than the machine's,
// a C++ compiler that targets it),
// compiled by the system's compiler into objects given to the build;
// arch_*.c into the archive libarch.a, so_*.c into the shared library
// libso.so (-fPIC -shared), both named with -L and -l (the program runs
// with LD_LIBRARY_PATH); ours_*.c compiled by this compiler (--emit=obj,
// with ours-flags:) into objects given to the build, ourlib_*.c into the
// archive libours.a (--emit=lib, -lours), oursso_*.c into the shared
// library liboursso.so (--emit=shared --c-lib=system, -loursso; the
// program runs with LD_LIBRARY_PATH), which cc_dlopen.c, if there is one,
// compiled by the system's C compiler, loads (its path the program's
// argument) and must print the dl-expect: lines; cc_main.c, if there is one,
// compiled and linked by the system's C compiler with the ours_ objects and
// libours.a into a second program (with the cc-flags: given), which must
// print the cc-expect: lines. Directives of the main file, in // or /* */ comments: expect:,
// expect-error: (E or C codes), expect-stderr:, expect-status:, flags:
// (--link=x paths are the directory's), cc-variants: flags | flags | ...
// (the sys_, arch_ and so_ files are compiled with each, the test run
// once per variant; -x86_64 and -aarch64 suffixes on the directive give a
// target's own), flag-variants: flags | flags | ... (the main file built
// with each, for every cc-variant), needs: c++, cxx-exceptions, cc-flags: (for cc_main.c's
// link), x86-64-only, main-object: ours | cc (main.c is compiled into an object, by this
// compiler with --emit=obj and the build's flags, or by the system's C compiler with the
// cc-variant's, which the build is given in its place: a C program whose main is an
// object's, or of objects alone).
const cLinkDir = path.join(root, 'cmd/axiom/internal/tests/c/link');
const cLinkDirs = fs.existsSync(cLinkDir) ? fs.readdirSync(cLinkDir).filter((n) => fs.statSync(path.join(cLinkDir, n)).isDirectory()).sort().map((n) => path.join(cLinkDir, n)) : [];
const linkArch = (process.env.AXIOM_NATIVE_TARGET || process.arch === 'arm64' && 'aarch64' || 'x86_64').replace(/^native$/, process.arch === 'arm64' ? 'aarch64' : 'x86_64');
const hostArch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const sysTool = (cxx) => {
  const names = linkArch === hostArch ? (cxx ? ['g++', 'c++', 'clang++'] : ['cc', 'gcc', 'clang']) : [`${linkArch}-linux-gnu-${cxx ? 'g++' : 'gcc'}`];
  for (const n of names) if (spawnSync('sh', ['-c', `command -v ${n}`]).status === 0) return n;
  // (for another processor, a C++ compiler that targets it)
  if (cxx && linkArch !== hostArch && spawnSync('sh', ['-c', 'command -v clang++']).status === 0) return `clang++ --target=${linkArch}-linux-gnu`;
  return null;
};
// The shared C++ runtime library for the target (cxx-exceptions), as the
// C++ compiler finds it, else the target's library directory's; or null.
const cxxRuntime = (cxx) => {
  for (const n of ['libstdc++.so', 'libstdc++.so.6']) {
    const [cmd, ...pre] = cxx.split(' ');
    const r = spawnSync(cmd, [...pre, `-print-file-name=${n}`], { encoding: 'utf8' });
    const p = (r.stdout || '').trim();
    if (r.status === 0 && path.isAbsolute(p) && fs.existsSync(p)) return fs.realpathSync(p);
  }
  for (const d of [`/usr/${linkArch}-linux-gnu/lib`, `/usr/lib/${linkArch}-linux-gnu`]) {
    if (fs.existsSync(path.join(d, 'libstdc++.so.6'))) return path.join(d, 'libstdc++.so.6');
  }
  return null;
};
const cLinkTest = async (dir) => {
  if (!native || noC || process.platform !== 'linux' || !/^(x86_64|aarch64)$/.test(linkArch)) return { skip: true, reason: 'Linux natively' };
  const cc = sysTool(false);
  if (!cc) return { skip: true, reason: 'no system C compiler for the target' };
  if (linkArch !== 'x86_64' && /(?:\/\/ |\/\* )x86-64-only\b/m.test(fs.readFileSync(path.join(dir, fs.existsSync(path.join(dir, 'main.ax')) ? 'main.ax' : 'main.c'), 'utf8'))) return { skip: true, reason: 'x86-64 only' };
  const axMain = fs.existsSync(path.join(dir, 'main.ax'));
  const main = path.join(dir, axMain ? 'main.ax' : 'main.c');
  const src = fs.readFileSync(main, 'utf8');
  const dv = (name) => [...src.matchAll(new RegExp(`(?:// |/\\* )${name}: ?(.*?)(?: \\*/)?$`, 'gm'))].map((m) => m[1]);
  const names = fs.readdirSync(dir).sort();
  const pick = (re) => names.filter((n) => re.test(n)).map((n) => path.join(dir, n));
  const needsCxx = dv('needs').some((x) => /c\+\+/.test(x));
  const cxx = needsCxx ? sysTool(true) : null;
  if (needsCxx && !cxx) return { skip: true, reason: 'no system C++ compiler' };
  const cxxExceptions = /(?:\/\/ |\/\* )cxx-exceptions\b/m.test(src);
  const cxxLib = cxxExceptions ? cxxRuntime(cxx) : null;
  if (cxxExceptions && !cxxLib) return { skip: true, reason: 'no C++ runtime library for the target' };
  const variantsOf = (d) => dv(d).flatMap((x) => x.split('|')).map((x) => x.trim());
  let variants = [...variantsOf('cc-variants'), ...variantsOf(`cc-variants-${linkArch}`)];
  if (!variants.length) variants = ['-O2'];
  // flag-variants: the build of the main file once with each (with every cc-variant)
  const flagVariants = variantsOf('flag-variants');
  if (flagVariants.length) variants = variants.flatMap((v) => flagVariants.map((f) => `${v} :: ${f}`));
  const errors = dv('expect-error'), want = dv('expect').join('\n');
  const status = dv('expect-status').length ? Number(dv('expect-status')[0]) : 0;
  const work = path.join(tmp, `link-${path.basename(dir)}`);
  fs.mkdirSync(work, { recursive: true });
  const run = async (cmd, args, what) => {
    const r = await spawnAsync(cmd, args, { encoding: 'utf8', timeout: compileTimeout, cwd: work });
    return r.status === 0 ? null : `${what} failed:\n${r.stdout}${r.stderr}`;
  };
  // this compiler's objects and archive (the same for every variant)
  const target = `--target=${linkArch}`;
  const oursFlags = dv('ours-flags').flatMap((x) => x.trim().split(/\s+/)).filter((x) => x);
  const ours = [];
  for (const f of pick(/^ours_.*\.c$/)) {
    const o = path.join(work, path.basename(f, '.c') + '.o');
    const p = await run(compiler, ['build', f, '--emit=obj', target, ...oursFlags, '-o', o], `compiling ${path.basename(f)} (--emit=obj)`);
    if (p) return p;
    ours.push(o);
  }
  const ourlib = pick(/^ourlib_.*\.c$/);
  if (ourlib.length) {
    const p = await run(compiler, ['build', ...ourlib, '--emit=lib', target, ...oursFlags, '-o', path.join(work, 'libours.a')], 'compiling the ourlib_ files (--emit=lib)');
    if (p) return p;
  }
  const oursso = pick(/^oursso_.*\.c$/);
  if (oursso.length) {
    const p = await run(compiler, ['build', ...oursso, '--emit=shared', '--c-lib=system', target, ...oursFlags, '-o', path.join(work, 'liboursso.so')], 'compiling the oursso_ files (--emit=shared)');
    if (p) return p;
  }
  for (const v of variants) {
    const [ccPart, flagPart = ''] = v.split(' :: ');
    const vf = ccPart.split(/\s+/).filter((x) => x);
    const objs = [];
    for (const f of pick(/^sys_.*\.(c|cpp)$/)) {
      const o = path.join(work, path.basename(f).replace(/\.\w+$/, '.o'));
      const isCxx = f.endsWith('.cpp');
      const [tool, ...pre] = (isCxx ? cxx : cc).split(' ');
      const cxxFlags = isCxx ? (cxxExceptions ? ['-fexceptions', '-frtti'] : ['-fno-exceptions', '-fno-rtti']) : [];
      const p = await run(tool, [...pre, '-c', ...vf, ...cxxFlags, f, '-o', o], `${isCxx ? cxx : cc} ${v} ${path.basename(f)}`);
      if (p) return p;
      objs.push(o);
    }
    const libFlags = [];
    const arch = pick(/^arch_.*\.c$/);
    if (arch.length) {
      const aos = [];
      for (const f of arch) {
        const o = path.join(work, path.basename(f, '.c') + '.o');
        const p = await run(cc, ['-c', ...vf, f, '-o', o], `${cc} ${path.basename(f)}`);
        if (p) return p;
        aos.push(o);
      }
      fs.rmSync(path.join(work, 'libarch.a'), { force: true });
      const p = await run('ar', ['rcs', path.join(work, 'libarch.a'), ...aos], 'ar');
      if (p) return p;
      libFlags.push('-larch');
    }
    const so = pick(/^so_.*\.c$/);
    if (so.length) {
      const p = await run(cc, ['-shared', '-fPIC', '-O2', ...so, '-o', path.join(work, 'libso.so')], `${cc} -shared`);
      if (p) return p;
      libFlags.push('-lso');
    }
    if (cxxLib) libFlags.push(cxxLib);
    if (ourlib.length) libFlags.push('-lours');
    if (oursso.length) libFlags.push('-loursso');
    const flags = [...dv('flags'), flagPart].flatMap((x) => x.trim().split(/\s+/)).filter((x) => x).map((x) => x.startsWith('--link=') ? `--link=${path.resolve(dir, x.slice(7))}` : x);
    const others = names.filter((n) => n !== path.basename(main) && /\.c$/.test(n) && !/^(sys|arch|so|ours|ourlib|oursso|cc)_/.test(n)).map((n) => path.join(dir, n));
    const out = path.join(work, 'prog');
    let mainInput = main;
    const mainObject = dv('main-object').map((x) => x.trim())[0];
    if (mainObject) {
      // main.c as an object (this compiler's or the system's), given in its place
      mainInput = path.join(work, 'main_obj.o');
      const p = mainObject === 'cc'
        ? await run(cc, ['-c', ...vf, main, '-o', mainInput], `${cc} ${v} main.c`)
        : await run(compiler, ['build', main, '--emit=obj', target, ...flags, '-o', mainInput], 'compiling main.c (--emit=obj)');
      if (p) return p;
    }
    const inputs = mainObject ? [...others, mainInput] : [main, ...others];
    const args = ['build', ...inputs, ...objs, ...ours, `-L${work}`, ...libFlags, '--format=agent-json', '-o', out, target, ...flags, ...extraFlags.filter((a) => !a.startsWith('--units='))];
    const c = await spawnAsync(compiler, args, { encoding: 'utf8', timeout: compileTimeout });
    if (errors.length) {
      let codes = [];
      try { codes = JSON.parse(c.stdout).diagnostics.filter((x) => x.severity === 'error').map((x) => x.code); } catch { codes = []; }
      if (c.status === 0) return `[${v}] expected errors ${errors.join(', ')}, but the build succeeded`;
      for (const e of errors) if (!codes.includes(e)) return `[${v}] expected ${e}, got [${codes.join(', ')}]:\n${c.stdout}${c.stderr}`;
      for (const t of dv('expect-stderr')) if (!c.stderr.includes(t)) return `[${v}] no '${t}' in the compiler's stderr:\n${c.stderr}`;
      continue;
    }
    if (c.status !== 0) return `[${v}] compilation failed:\n${c.stdout}${c.stderr}`;
    const env = { ...process.env, LD_LIBRARY_PATH: work };
    const r = await spawnExeAsync(out, [], { encoding: 'utf8', timeout: runTimeout, env });
    if (r.error && r.error.code === 'ETIMEDOUT') return `[${v}] timed out after ${runTimeout / 1000} s`;
    const got = r.stdout.split('\n');
    if (got[got.length - 1] === '') got.pop();
    if (r.status !== status) return { problem: `[${v}] exit status ${r.status} (signal ${r.signal}), expected ${status}; output:\n${got.join('\n')}`, stderr: r.stderr };
    if (want !== got.join('\n')) return { problem: `[${v}] output mismatch\n--- expected\n${want}\n--- got\n${got.join('\n')}`, stderr: r.stderr };
    for (const t of dv('expect-stderr')) if (!r.stderr.includes(t)) return `[${v}] no '${t}' in the program's stderr:\n${r.stderr}`;
  }
  // the compiler's shared library loaded by a program of the system's
  // toolchain (dlopen, dlsym)
  const ccDl = path.join(dir, 'cc_dlopen.c');
  if (fs.existsSync(ccDl) && oursso.length) {
    const out3 = path.join(work, 'dl-prog');
    const p = await run(cc, [ccDl, '-o', out3, '-ldl'], `${cc} (a program that loads the compiler's shared library)`);
    if (p) return p;
    const r = await spawnExeAsync(out3, [path.join(work, 'liboursso.so')], { encoding: 'utf8', timeout: runTimeout });
    const got = r.stdout.split('\n');
    if (got[got.length - 1] === '') got.pop();
    const want3 = dv('dl-expect').join('\n');
    if (r.status !== 0 || want3 !== got.join('\n')) return { problem: `the program loading the shared library: exit status ${r.status}\n--- expected\n${want3}\n--- got\n${got.join('\n')}`, stderr: r.stderr };
  }
  // the compiler's objects linked by the system's toolchain
  const ccMain = path.join(dir, 'cc_main.c');
  if (fs.existsSync(ccMain)) {
    const out2 = path.join(work, 'cc-prog');
    const ccFlags = dv('cc-flags').flatMap((x) => x.trim().split(/\s+/)).filter((x) => x);
    const p = await run(cc, [ccMain, ...ours, ...(ourlib.length ? [`-L${work}`, '-lours'] : []), ...ccFlags, '-o', out2], `${cc} (linking the compiler's objects)`);
    if (p) return p;
    const r = await spawnExeAsync(out2, [], { encoding: 'utf8', timeout: runTimeout });
    const got = r.stdout.split('\n');
    if (got[got.length - 1] === '') got.pop();
    const want2 = dv('cc-expect').join('\n');
    if (r.status !== 0 || want2 !== got.join('\n')) return { problem: `the system toolchain's program: exit status ${r.status}\n--- expected\n${want2}\n--- got\n${got.join('\n')}`, stderr: r.stderr };
  }
  return null;
};
await section('', byFile(cLinkDirs, '[c-link]', cLinkTest), { parallel: true, buildOnly: true, note: buildNote, slow: true });

// The cc command (docs/c.md, "The cc command"): each directory of
// cmd/axiom/internal/tests/c/cc/ is a test, natively on Linux: its test.sh
// runs (sh, in a copy of the directory, with CC set to the compiler's
// `cc` command, which it uses as a makefile or configure script would, OPT
// to the suite's -O level, and CC_LIB to c/cc/lib.sh, the scripts' helpers)
// and passes if it exits with status 0; what it prints is the report of a
// failure. The scripts run no other C compiler.
const cCcDir = path.join(root, 'cmd/axiom/internal/tests/c/cc');
const cCcDirs = fs.existsSync(cCcDir) ? fs.readdirSync(cCcDir).filter((n) => fs.statSync(path.join(cCcDir, n)).isDirectory()).sort().map((n) => path.join(cCcDir, n)) : [];
const cCcTest = async (dir) => {
  if (!native || noC || buildOnly || process.platform !== 'linux' || process.env.AXIOM_NATIVE_TARGET) return { skip: true, reason: 'Linux natively' };
  const work = path.join(tmp, `cc-${path.basename(dir)}`);
  fs.cpSync(dir, work, { recursive: true });
  const env = { ...process.env, CC: `${compiler} cc`, AXIOM: compiler, CC_LIB: path.join(cCcDir, 'lib.sh'), OPT: extraFlags.find((a) => /^-O/.test(a)) || '-O0' };
  const r = await spawnAsync('sh', ['test.sh'], { encoding: 'utf8', timeout: compileTimeout, cwd: work, env });
  if (r.error && r.error.code === 'ETIMEDOUT') return `timed out after ${compileTimeout / 1000} s`;
  return r.status === 0 ? null : `test.sh: exit status ${r.status}:\n${r.stdout}${r.stderr}`;
};
await section('', byFile(cCcDirs, '[c-cc]', cCcTest), { parallel: true, slow: true });

// The hosted C library (docs/c.md, "The C library"): each
// cmd/axiom/internal/tests/c/lib/<part>/*.c is a hosted C program, built
// with the library (and c/mix/print.ax, which print.h declares, and the
// files of its uses: directive) at the suite's optimization level for wasm32
// (AXIOM_C_TARGET=wasm64: wasm64), or with --native for the
// machine, and run in a process of its own whose working directory is a
// scratch directory. Directives, in // or /* */ comments: expect: <line>
// (standard output, in order), expect-status: <n> (default 0),
// expect-signal: <n> (the default action of signal n ends it),
// expect-stderr: <text> (standard error has it), expect-error: <code> (the
// build fails with it), flags:, native-only, wasm-only, linux-only
// (natively on Linux), posix-only (natively on Linux or macOS),
// windows-only (natively for a Windows target), x86-64-only (not for an
// AArch64 target); env: NAME=value (in the
// program's environment); stdin:
// <line> (the lines are the standard input, else it is empty);
// merge-stderr (standard error goes to standard output's file, so that the
// order of the two shows); check-only (only checked, with axiom check:
// with expect-error: codes, it must fail with them); host-flags: <flags>
// (on WebAssembly, for the node host: --files=memory, --root=dir);
// wasm-flags: <flags> (more compiler flags on WebAssembly, such as
// --features=+exception-handling).
const cLibDir = path.join(root, 'cmd/axiom/internal/tests/c/lib');
const cLibFiles = fs.existsSync(cLibDir) ? fs.readdirSync(cLibDir).filter((n) => fs.statSync(path.join(cLibDir, n)).isDirectory()).sort()
  .flatMap((n) => cFilesIn(path.join(cLibDir, n))) : [];
const cLibTest = async (f) => {
  const src = fs.readFileSync(f, 'utf8');
  const dv = (name) => [...src.matchAll(new RegExp(`/\\* ${name}: ?(.*?) \\*/|// ${name}: ?(.*?)$`, 'gm'))].map((m) => m[1] ?? m[2]);
  const has = (name) => new RegExp(`(?:// |/\\* )${name}\\b`, 'm').test(src);
  const nt = process.env.AXIOM_NATIVE_TARGET || '';
  if ((native && has('wasm-only')) || (!native && has('native-only'))) return { skip: true, reason: native ? 'wasm only' : 'native only' };
  if (has('linux-only') && (!native || /windows|macos|darwin/.test(nt) || process.platform !== 'linux')) return { skip: true, reason: 'Linux only' };
  if (has('posix-only') && (!native || /windows/.test(nt))) return { skip: true, reason: 'Linux and macOS only' };
  if (has('windows-only') && !(native && /windows/.test(nt))) return { skip: true, reason: 'Windows only' };
  if (has('x86-64-only') && native && (/aarch64/.test(nt) || (!nt && process.arch !== 'x64'))) return { skip: true, reason: 'x86-64 only' };
  const flags = dv('flags').flatMap((x) => x.trim().split(/\s+/));
  if (!native) flags.push(...dv('wasm-flags').flatMap((x) => x.trim().split(/\s+/)));
  const errors = dv('expect-error');
  if (has('check-only')) {
    const c = await spawnAsync(compiler, ['check', f, '--format=agent-json', ...flags], { encoding: 'utf8', timeout: compileTimeout });
    if (!errors.length) return c.status === 0 ? null : `the check failed:\n${c.stdout}${c.stderr}`;
    let codes = [];
    try { codes = JSON.parse(c.stdout).diagnostics.filter((x) => x.severity === 'error').map((x) => x.code); } catch { codes = []; }
    for (const e of errors) if (!codes.includes(e)) return `expected ${e}, got [${codes.join(', ')}]:\n${c.stdout}${c.stderr}`;
    return null;
  }
  const status = dv('expect-status').length ? Number(dv('expect-status')[0]) : 0;
  const rel = path.relative(cLibDir, f).replace(/[\/\\]/g, '-').replace(/\.c$/, '');
  const out = path.join(tmp, `clib-${rel}${native ? '' : '.wasm'}`);
  const uses = dv('uses').flatMap((x) => x.trim().split(/\s+/)).map((x) => path.resolve(path.dirname(f), x));
  const args = ['build', f, path.join(root, 'cmd/axiom/internal/tests/c/mix/print.ax'), ...uses, '--format=agent-json',
    `-I${path.join(root, 'cmd/axiom/internal/tests/c/mix')}`, '-o', out, ...flags, ...extraFlags.filter((a) => !a.startsWith('--units='))];
  if (native) args.push(nativeTarget);
  else if (process.env.AXIOM_C_TARGET && !flags.some((x) => x.startsWith('--target='))) args.push(`--target=${process.env.AXIOM_C_TARGET}`);
  const c = await spawnAsync(compiler, args, { encoding: 'utf8', timeout: compileTimeout });
  if (c.error && c.error.code === 'ETIMEDOUT') return `the compiler did not finish in ${compileTimeout / 1000} s`;
  if (errors.length) {
    let codes = [];
    try { codes = JSON.parse(c.stdout).diagnostics.filter((x) => x.severity === 'error').map((x) => x.code); } catch { codes = []; }
    if (c.status === 0) return `expected errors ${errors.join(', ')}, but the build succeeded`;
    for (const e of errors) if (!codes.includes(e)) return `expected ${e}, got [${codes.join(', ')}]:\n${c.stdout}${c.stderr}`;
    return null;
  }
  if (c.status !== 0) return `compilation failed:\n${c.stdout}${c.stderr}`;
  if (buildOnly) return checkBuilt(out);
  { const bad = checkWindowsExe(out); if (bad) return bad; }
  const cwd = path.join(tmp, `clib-${rel}.dir`);
  fs.mkdirSync(cwd, { recursive: true });
  const stdinLines = dv('stdin');
  const input = stdinLines.length ? stdinLines.join('\n') + '\n' : '';
  const merged = has('merge-stderr');
  const outFile = path.join(cwd, 'out.txt'), errFile = path.join(cwd, 'err.txt');
  const outFd = fs.openSync(outFile, 'w'), errFd = merged ? outFd : fs.openSync(errFile, 'w');
  const hostFlags = dv('host-flags').flatMap((x) => x.trim().split(/\s+/));
  const [cmd, ...cargs] = native ? [...execWrap, out] : [process.execPath, path.join(root, 'std/internal/runtime/host.mjs'), ...hostFlags, out];
  const r = await new Promise((resolve) => {
    let p;
    // (env: NAME=value: in the program's environment)
    const env = { ...process.env, ...Object.fromEntries(dv('env').map((x) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)])) };
    try { p = spawn(cmd, cargs, { cwd, env, stdio: ['pipe', outFd, errFd] }); } catch (e) { resolve({ status: null, error: e }); return; }
    const timer = setTimeout(() => { p.kill('SIGTERM'); resolve({ status: null, timedOut: true }); }, runTimeout);
    p.on('error', (e) => { clearTimeout(timer); resolve({ status: null, error: e }); });
    p.on('close', (st, signal) => { clearTimeout(timer); resolve({ status: st, signal }); });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
  fs.closeSync(outFd);
  if (!merged) fs.closeSync(errFd);
  if (r.timedOut) return `timed out after ${runTimeout / 1000} s`;
  const text = (file) => fs.readFileSync(file, 'utf8');
  const got = text(outFile).split('\n').map((l) => l.replace(/\r$/, ''));
  if (got[got.length - 1] === '') got.pop();
  const stderr = merged ? '' : text(errFile);
  const want = dv('expect');
  // (expect-signal: <n>: on Linux and macOS the system's default action
  // kills the process with signal n; elsewhere the library ends it with
  // status 3 for SIGABRT, 128 + n for the others: lib/c/include/signal.h)
  const sig = dv('expect-signal').length ? Number(dv('expect-signal')[0]) : 0;
  const names = { 2: 'SIGINT', 4: 'SIGILL', 6: 'SIGABRT', 8: 'SIGFPE', 11: 'SIGSEGV', 15: 'SIGTERM' };
  if (sig && native && !/windows/.test(nt)) {
    if (r.signal !== names[sig]) return { problem: `ended with status ${r.status} (signal ${r.signal}), expected signal ${names[sig]}; output:\n${got.join('\n')}`, stderr };
  } else if (r.status !== (sig ? (sig === 6 ? 3 : 128 + sig) : status)) {
    return { problem: `exit status ${r.status} (signal ${r.signal}), expected ${sig ? (sig === 6 ? 3 : 128 + sig) : status}; output:\n${got.join('\n')}`, stderr };
  }
  for (const t of dv('expect-stderr')) if (!stderr.includes(t)) return { problem: `no '${t}' in the program's stderr`, stderr };
  return { problem: want.join('\n') === got.join('\n') ? null : `output mismatch\n--- expected\n${want.join('\n')}\n--- got\n${got.join('\n')}`, stderr: dv('expect-stderr').length ? '' : stderr };
};
await section('', byFile(cLibFiles, '[c-lib]', cLibTest), { parallel: true, buildOnly: true, note: buildNote, slow: true });
// The C library's index (lib/c/lib/index: which unit defines each name, for
// loading the library on demand) is what cmd/internal/tools/gen_c_lib_index.mjs
// writes from the sources.
await section('', {
  'C library: lib/c/lib/index is current': async () => {
    const r = await spawnAsync(process.execPath, [path.join(root, 'cmd/internal/tools/gen_c_lib_index.mjs'), '--check'],
      { encoding: 'utf8', env: { ...process.env, AXIOM: compiler }, timeout: compileTimeout });
    return r.status === 0 ? null : `${r.stdout}${r.stderr}`;
  },
  // (every header in every --c-std declares and defines only its
  // standard's names and those reserved to it, and all the names its
  // standard requires: tools/c_header_names.mjs, c/headers/names.txt)
  'C library: the headers\' names are their standards\'': async () => {
    const r = await spawnAsync(process.execPath, [path.join(root, 'cmd/axiom/internal/tests/tools/c_header_names.mjs')],
      { encoding: 'utf8', env: { ...process.env, AXIOM: compiler }, timeout: compileTimeout });
    return r.status === 0 ? null : `${r.stdout}${r.stderr}`;
  },
  // (every Constraints paragraph of clause 6 violated, and diagnosed:
  // tools/c_constraints.mjs over c/constraints.txt; docs/c-conformance.md)
  'C conformance: every constraint is diagnosed': async () => {
    const r = await spawnAsync(process.execPath, [path.join(root, 'cmd/axiom/internal/tests/tools/c_constraints.mjs')],
      { encoding: 'utf8', env: { ...process.env, AXIOM: compiler }, timeout: 4 * compileTimeout });
    return r.status === 0 ? null : `${r.stdout}${r.stderr}`;
  },
  // (every translation limit of 5.2.4.1 reached, and exceeded: tools/c_limits.mjs)
  'C conformance: the translation limits': async () => {
    const r = await spawnAsync(process.execPath, [path.join(root, 'cmd/axiom/internal/tests/tools/c_limits.mjs')],
      { encoding: 'utf8', env: { ...process.env, AXIOM: compiler }, timeout: 10 * compileTimeout });
    return r.status === 0 ? null : `${r.stdout}${r.stderr}`;
  },
}, { slow: true });

// The C driver (main.ax: c_option, c_options, check_c_options, build_c;
// c/cc.ax): every option, several translation units, and the errors of
// options and files. The sources are written into a directory of their own.
function cDriverCases() {
  const dir = path.join(tmp, 'c-driver');
  const write = (files) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const [n, t] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true });
      fs.writeFileSync(path.join(dir, n), t);
    }
  };
  const ax = (args) => spawnAsync(compiler, args, { encoding: 'utf8', cwd: dir, timeout: compileTimeout });
  const fatal = async (args, re) => {
    const c = await ax(args);
    return c.status === 2 && re.test(c.stderr) ? null : `${args.join(' ')}: status ${c.status}, expected ${re}:\n${c.stdout}${c.stderr}`;
  };
  const codes = (c) => { try { return JSON.parse(c.stdout).diagnostics.map((x) => `${x.severity[0]}:${x.code}`); } catch { return null; } };
  return {
    'C: --c-std= names': async () => {
      write({ 'std.c': 'long v = __STDC_VERSION__;\n' });
      const want = { c89: '__STDC_VERSION__', c90: '__STDC_VERSION__', c95: '199409L', c99: '199901L', c11: '201112L',
        c17: '201710L', c18: '201710L', c23: '202311L', gnu89: '__STDC_VERSION__', gnu90: '__STDC_VERSION__',
        gnu99: '199901L', gnu11: '201112L', gnu17: '201710L', gnu18: '201710L', gnu23: '202311L' };
      for (const [n, v] of Object.entries(want)) {
        const c = await ax(['build', 'std.c', '--emit=c-pp', `--c-std=${n}`]);
        if (c.status !== 0 || c.stdout.trim() !== `long v = ${v};`) return `--c-std=${n}: ${c.stdout}${c.stderr}`;
      }
      const d = await ax(['build', 'std.c', '--emit=c-pp']);
      if (d.stdout.trim() !== 'long v = 201710L;') return `the default is not c17: ${d.stdout}`;
      for (const bad of ['--c-std=gnu95', '--c-std=GNU99', '--c-char=yes', '--c-int=8', '--c-long=16', '--c-long-double=96']) {
        const p = await fatal(['build', 'std.c', bad], /E9001/);
        if (p) return p;
      }
      // (long double's formats where the target's ABIs have them: the x87's on x86-64 Linux only)
      for (const [t, bad] of [['wasm32', '80'], ['aarch64', '80'], ['x86_64-windows', '128'], ['aarch64-macos', '80']]) {
        const p = await fatal(['build', 'std.c', `--target=${t}`, `--c-long-double=${bad}`], /--c-long-double=\d+ is not supported for --target=/);
        if (p) return p;
      }
      return fatal(['build', 'std.c', '--c-int=64', '--c-long=32'], /--c-long must be at least --c-int/);
    },
    'C: -D, -U and -I, in order': async () => {
      write({ 'm.c': 'A B C f(3) E\n#ifdef Z\nz\n#endif\n#include <h.h>\n#include "h.h"\n#include <g.h>\n',
        'i1/h.h': 'one\n', 'i2/h.h': 'two\n', 'i2/g.h': 'three\n', 'h.h': 'local\n' });
      const lines = (c) => c.stdout.split('\n').filter((l) => l.trim()).join('|');
      let c = await ax(['build', 'm.c', '--emit=c-pp', '-DA', '-DB=2', '-Df(x)=x+1', '-DC=', '-DZ', '-UZ', '-Ii1', '-Ii2']);
      if (lines(c) !== '1 2 3+1 E|one|local|three') return `-D -U -I: ${c.stdout}${c.stderr}`;
      c = await ax(['build', 'm.c', '--emit=c-pp', '-D', 'E=5', '-U', 'E', '-DE=6', '-I', 'i2', '-Ii1', '-DZ']);
      if (lines(c) !== 'A B C f(3) 6|z|two|local|three') return `-D NAME, -U NAME, -I dir: ${c.stdout}${c.stderr}`;
      c = await ax(['build', 'm.c', '--emit=c-pp', '-D3x', '--format=agent-json']);
      if (c.status !== 1 || !(codes(c) || []).includes('e:C1052')) return `-D3x: ${c.stdout}${c.stderr}`;
      let p = await fatal(['build', 'm.c', '-Inope'], /include directory 'nope' \(-I\) does not exist/);
      if (p) return p;
      p = await fatal(['build', 'm.c', '-Ih.h'], /is not a directory/);
      return p || fatal(['build', 'm.c', '-D'], /'-D' needs a value/);
    },
    'C: several translation units': async () => {
      write({
        'a.c': '#include "host.h"\nstatic int helper(int x) { return x * 2; }\nint counter;\nextern int shared;\n' +
          'int b_func(int);\nint tentative;\nint main(void) {\n    counter = 5;\n' +
          '    print_i64(helper(b_func(1)) + shared + tentative);\n    return 0;\n}\n',
        'b.c': 'static int helper(int x) { return x + 100; }\nextern int counter;\nint shared = 7;\n' +
          'int b_func(int y) { return helper(y) + counter; }\n',
        'c.c': 'int counter = 3;\nint b_func(int y) { return y; }\n',
        'lib.c': 'int lib_f(int x) { return x + 1; }\nstatic int g;\n',
      });
      const out = path.join(dir, 'ab.wasm');
      const inc = `-I${path.join(root, 'cmd/axiom/internal/tests/c')}`;
      let c = await ax(['build', 'a.c', 'b.c', inc, '-o', out]);
      if (c.status !== 0) return `a.c b.c: ${c.stdout}${c.stderr}`;
      const r = await runWasm(out);
      // (each unit's helper is its own; counter, shared and tentative are one object each)
      if (r.trapped || r.out.join('|') !== '219') return `a.c b.c printed ${r.out.join('|')} ${r.msg || ''}`;
      c = await ax(['build', 'a.c', 'b.c', 'c.c', inc, '--format=agent-json']);
      if (c.status !== 1 || (codes(c) || []).join(' ') !== 'e:C3064 e:C3064') return `a.c b.c c.c: ${c.stdout}${c.stderr}`;
      c = await ax(['check', 'a.c', 'b.c', inc]);
      if (c.status !== 0) return `check a.c b.c: ${c.stdout}${c.stderr}`;
      c = await ax(['build', 'lib.c', '--format=agent-json']);
      if (c.status !== 1 || (codes(c) || []).join(' ') !== 'e:C3063') return `lib.c without main: ${c.stdout}${c.stderr}`;
      c = await ax(['build', 'lib.c', '--emit=obj', '-o', path.join(dir, 'lib.o')]);
      if (c.status !== 0 || !fs.statSync(path.join(dir, 'lib.o')).size) return `lib.c --emit=obj: ${c.stdout}${c.stderr}`;
      c = await ax(['build', 'lib.c', '--emit=ir', '-o', path.join(dir, 'lib.ir')]);
      const ir = c.status === 0 ? fs.readFileSync(path.join(dir, 'lib.ir'), 'utf8') : '';
      if (!ir.includes('@lib_f(') || ir.includes('__axiom_c_main')) return `lib.c --emit=ir: the units' code alone expected:\n${c.stderr}`;
      return fatal(['build', 'a.c', 'b.c', '--emit=c-pp'], /--emit=c-pp takes one C source/);
    },
    'C: options for Axiom code, C options without C sources': async () => {
      write({ 'w.c': 'int main(void) { return 0; }\n', 'x.ax': 'export fn main() i32 {\n    return 0;\n}\n' });
      for (const o of ['--overflow=trap', '--sanitize=address', '--coverage=afl', '--emit-header=w.h', '--units=module']) {
        const p = await fatal(['build', 'w.c', o], /is an option for Axiom code, and not for C sources/);
        if (p) return p;
      }
      for (const o of ['--c-std=c99', '--c-char=signed', '--c-int=16', '--c-long=32', '-DX', '-UX']) {
        const p = await fatal(['build', 'x.ax', o], /is an option for C sources, and the input is not one/);
        if (p) return p;
      }
      // (both have a main: a C program's Axiom module exports main, an
      // Axiom program's C unit defines one)
      for (const [args, want] of [[['w.c', 'x.ax'], 'e:E0802'], [['x.ax', 'w.c'], 'e:C3066'], [['w.c', '--link=x.ax'], 'e:E0802']]) {
        const c = await ax(['build', ...args, '--format=agent-json']);
        if (c.status !== 1 || !(codes(c) || []).includes(want)) return `${args.join(' ')}: ${c.stdout}${c.stderr}`;
      }
      for (const cmd of ['test', 'profile']) {
        const p = await fatal([cmd, 'w.c'], new RegExp(`axiom ${cmd} does not take a C source`));
        if (p) return p;
      }
      const p = await fatal(['ide', 'w.c', '--query=diagnostics'], /axiom ide answers about Axiom sources/);
      return p || fatal(['fmt', 'w.c'], /axiom fmt formats Axiom sources, and 'w.c' is a C source/);
    },
    'C: files, outputs, --emit and -O, warnings and --format=agent-json': async () => {
      write({ 'p.c': '#include "host.h"\nint main(void) {\n    print_i64(6 * 7);\nunused:\n    return 0;\n}\n', 'd.c/x': '' });
      const inc = `-I${path.join(root, 'cmd/axiom/internal/tests/c')}`;
      let p = await fatal(['build', 'nosuch.c'], /E0211.*cannot read 'nosuch.c'/);
      if (!p) p = await fatal(['build', 'p.c', 'nosuch.c', inc], /E0211.*cannot read 'nosuch.c'/);
      if (!p) p = await fatal(['build', 'p.c', inc, '-o', '.'], /the output '.' is a directory/);
      if (!p) p = await fatal(['build', 'p.c', inc, '--emit=asm'], /--emit=asm is not supported/);
      if (!p) p = await fatal(['build', 'p.c', inc, '--emit=nothing'], /unknown --emit kind/);
      if (p) return p;
      for (const o of ['-O0', '-O1', '-O2', '-O3', '-g']) {
        const out = path.join(dir, `p${o}.wasm`);
        const c = await ax(['build', 'p.c', inc, o, '-o', out, '--format=agent-json']);
        // (a warning does not fail the build, and is in the JSON)
        if (c.status !== 0 || (codes(c) || []).join(' ') !== 'w:C4040') return `${o}: status ${c.status}: ${c.stdout}${c.stderr}`;
        const r = await runWasm(out);
        if (r.out.join('|') !== '42') return `${o}: printed ${r.out.join('|')}`;
      }
      for (const [e, want] of [['c-pp', /print_i64\(6 \* 7\)/], ['c-tokens', /^keyword int/m], ['c-ast', /^translation-unit/]]) {
        const c = await ax(['build', 'p.c', inc, `--emit=${e}`]);
        if (c.status !== 0 || !want.test(c.stdout)) return `--emit=${e}: ${c.stdout.slice(0, 200)}${c.stderr}`;
      }
      const c = await ax(['build', '--help']);
      return c.status === 0 && /--c-std=c89\|c90\|c95\|c99\|c11\|c17\|c18\|c23/.test(c.stderr) ? null : `--help: ${c.stderr}`;
    },
    'C: thread-locals and atomics in a program linked statically': async () => {
      if (!native || noC) return { skip: true, reason: 'Linux targets only' };
      // (no C library: the compiler's linker, the runtime's threads and TLS blocks; the exit status says)
      write({ 'tls.c': '#include <threads.h>\nint g[4];\n_Thread_local int *tp = &g[2];\n' +
        '_Thread_local int tv = 7;\n_Thread_local long long tz;\n_Atomic int bad, sum;\n' +
        'static int w(void *a) {\n    int id = (int)(long long)a;\n    if (tp != &g[2] || tv != 7 || tz != 0) bad++;\n' +
        '    tv = id; tz = id * 10; tp = &g[id];\n    for (int i = 0; i < 1000; i++) sum++;\n' +
        '    if (tv != id || tz != id * 10 || tp != &g[id]) bad++;\n    return 0;\n}\nint main(void) {\n    thrd_t t[3];\n' +
        '    for (int i = 0; i < 3; i++) thrd_create(&t[i], w, (void *)(long long)i);\n' +
        '    for (int i = 0; i < 3; i++) thrd_join(t[i], 0);\n' +
        '    return bad * 100 + (sum == 3000) * 10 + (tv == 7) + (tp == &g[2]) * 2;\n}\n' });
      for (const o of ['-O0', '-O2']) {
        const out = path.join(dir, `tls${o}`);
        const c = await ax(['build', 'tls.c', o, nativeTarget, '-o', out]);
        if (c.status !== 0) return `build ${o}: ${c.stdout}${c.stderr}`;
        const r = execWrap.length ? spawnSync(execWrap[0], [...execWrap.slice(1), out], { encoding: 'utf8' })
          : spawnSync(out, [], { encoding: 'utf8' });
        if (r.status !== 13) return `${o}: exit status ${r.status} (13 expected) ${r.stderr || ''}`;
      }
      return null;
    },
    'C: C and Axiom in one program: the command line': async () => {
      write({ 'm.ax': 'extern "C" {\n    fn c_f(x: i32) i32;\n}\n\nexport fn main() i32 {\n    return unsafe(c_f(2)) - 4;\n}\n',
        'f.c': '#ifndef K\n#error K\n#endif\nint c_f(int x) { return x * K; }\n',
        'cm.c': 'int ax_g(int);\nint main(void) { return ax_g(3) - 9; }\n',
        'g.ax': 'export fn ax_g(x: i32) i32 {\n    return x * 3;\n}\n' });
      const run = async (args) => {
        const out = path.join(dir, 'mixed.wasm');
        const c = await ax(['build', ...args, '-o', out]);
        if (c.status !== 0) return `${args.join(' ')}: ${c.stdout}${c.stderr}`;
        const r = spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8' });
        return r.status === 0 ? null : `${args.join(' ')}: the program exited with ${r.status}: ${r.stderr}`;
      };
      // C options apply to the C units, Axiom options to the Axiom code
      let p = await run(['m.ax', 'f.c', '-DK=2', '--c-std=c99', '--overflow=trap', '-O2']);
      if (!p) p = await run(['cm.c', 'g.ax']);
      if (!p) p = await run(['cm.c', '--link=g.ax', '-O1']);
      // the header of the Axiom program's exports is written before the C units are read
      write({ 'h.ax': 'extern "C" {\n    fn c_h() i32;\n}\n\nexport fn ax_h(x: i32) i32 {\n    return x + 1;\n}\n\n' +
        'export fn main() i32 {\n    return unsafe(c_h()) - 8;\n}\n', 'h.c': '#include "gen/h.h"\nint c_h(void) { return ax_h(7); }\n' });
      fs.mkdirSync(path.join(dir, 'gen'), { recursive: true });
      if (!p) p = await run(['h.ax', 'h.c', '--emit-header=gen/h.h', '--c-std=c11']);
      if (p) return p;
      let c = await ax(['check', 'm.ax', 'f.c', '-DK=1']);
      if (c.status !== 0) return `check m.ax f.c: ${c.stdout}${c.stderr}`;
      c = await ax(['check', 'm.ax', 'f.c']);
      if (c.status !== 1 || !/#error/.test(c.stderr)) return `check without -DK: ${c.stdout}${c.stderr}`;
      // (axiom test takes C units: c/mix/test_with_c; axiom ide does not)
      p = await fatal(['ide', 'm.ax', 'f.c', '-DK=2'], /axiom ide does not take C sources/);
      if (!p) p = await fatal(['build', 'm.ax', 'f.c', '--emit=c-pp'], /takes one C source, and no Axiom source/);
      if (!p) p = await fatal(['build', 'm.ax', 'f.c', '--units=module'], /--units is an option for Axiom code/);
      if (!p) p = await fatal(['build', 'm.ax', 'g.ax'], /unexpected argument 'g.ax'/);
      return p || fatal(['build', 'cm.c', 'g.ax', '--overflow=trap'], /--overflow is an option for Axiom code/);
    },
    'C: what is linked: only what is reached': async () => {
      // a library of 200 functions and a large table, of which a program
      // calls one: the executable is the size of the program without it
      let lib = '';
      for (let i = 0; i < 200; i++) lib += `int lib_f${i}(int x) { int s = 0; for (int k = 0; k < x; k++) s += k * ${i} + (s >> 3); return s ^ ${i}; }\n`;
      lib += 'static char lib_table[50000] = {1};\nint lib_t(int i) { return lib_table[i]; }\n';
      write({ 'lib.c': lib, 'hello.c': 'int lib_f7(int);\nint main(void) { return lib_f7(3) & 1; }\n',
        'alone.c': 'static int lib_f7(int x) { int s = 0; for (int k = 0; k < x; k++) s += k * 7 + (s >> 3); return s ^ 7; }\n' +
          'int main(void) { return lib_f7(3) & 1; }\n',
        'ax.ax': 'extern "C" {\n    fn lib_f7(x: i32) i32;\n}\n\nexport fn main() i32 {\n    return unsafe(lib_f7(3)) & 1;\n}\n' });
      const targets = ['wasm32', 'x86_64', 'aarch64', 'x86_64-windows', 'aarch64-macos'];
      for (const t of targets) {
        for (const o of ['-O0', '-O2']) {
          const size = async (args) => {
            const out = path.join(dir, `size-${t}${o}`);
            const c = await ax(['build', ...args, `--target=${t}`, o, '--pdb=off', '-o', out]);
            return c.status === 0 ? fs.statSync(out).size : `${args.join(' ')} --target=${t} ${o}: ${c.stdout}${c.stderr}`;
          };
          const a = await size(['hello.c', 'lib.c']), b = await size(['alone.c']), x = await size(['ax.ax', 'lib.c']);
          for (const v of [a, b, x]) if (typeof v === 'string') return v;
          // (the program's own code is the same, but for its symbol names and a few bytes of alignment)
          if (a > b + 1024) return `--target=${t} ${o}: ${a} bytes with the library, ${b} without`;
          if (x > a + 1024 * 64) return `--target=${t} ${o}: an Axiom program with the library: ${x} bytes`;
        }
      }
      // an object keeps every definition
      const obj = path.join(dir, 'lib.o');
      const c = await ax(['build', 'lib.c', '--emit=obj', '--target=x86_64', '-o', obj]);
      if (c.status !== 0 || !fs.readFileSync(obj).includes('lib_f199')) return `lib.c --emit=obj: ${c.stdout}${c.stderr}`;
      return null;
    },
    'C: the C library directories (lib/c/lib, lib/c/rt)': async () => {
      // the standard library, linked, and beside it libraries whose c/lib
      // and c/rt are this test's (c/include is the real one's, linked)
      const fake = path.join(dir, 'fakeroot');
      const std = path.join(fake, 'std'), lc = path.join(fake, 'lib/c');
      fs.rmSync(fake, { recursive: true, force: true });
      fs.mkdirSync(path.join(lc, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(lc, 'rt'), { recursive: true });
      fs.symlinkSync(path.join(root, 'std'), std);
      fs.symlinkSync(path.join(root, 'lib/c/include'), path.join(lc, 'include'));
      fs.writeFileSync(path.join(lc, 'lib/a.c'), 'int rt_twice(int);\nint lib_used(int x) { return rt_twice(x) + 1; }\n' +
        'int lib_replaced(int x) { return -1; }\nint rt_unused_fn(int);\nint lib_unused(int x) { return rt_unused_fn(x); }\n');
      fs.writeFileSync(path.join(lc, 'rt/rt.ax'), 'export fn rt_twice(x: i32) i32 {\n    return x * 2;\n}\n\n' +
        'export fn rt_unused_fn(x: i32) i32 {\n    return x;\n}\n');
      write({ 'use.c': 'int lib_used(int);\nint lib_replaced(int x) { return x + 100; }\n' +
        'int main(void) { return lib_used(20) + lib_replaced(0) - 141; }\n' });
      const out = path.join(dir, 'use.wasm');
      let c = await ax(['build', 'use.c', `--std=${std}`, '-o', out]);
      if (c.status !== 0) return `use.c with the library: ${c.stdout}${c.stderr}`;
      let r = spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8' });
      if (r.status !== 0) return `use.c: exit ${r.status} ${r.stderr}`;
      if (fs.readFileSync(out).includes('rt_unused_fn')) return 'an unused export of lib/c/rt is in the program';
      // without the library, lib_used is the host's (WebAssembly imports it)
      c = await ax(['build', 'use.c', `--std=${std}`, '--c-freestanding', '-o', out]);
      if (c.status !== 0) return `--c-freestanding: ${c.stdout}${c.stderr}`;
      const imps = WebAssembly.Module.imports(new WebAssembly.Module(fs.readFileSync(out))).map((i) => `${i.module}.${i.name}`);
      if (!imps.includes('env.lib_used')) return `--c-freestanding: imports ${imps.join(', ')}`;
      return null;
    },
    'C: a package with C sources (c-sources)': async () => {
      write({ 'pk/axiom.toml': '[package]\nname = "pk"\nversion = "0.1.0"\nc-sources = "csrc"\n',
        'pk/src/main.ax': 'extern "C" {\n    fn c_sq(x: i32) i32;\n}\n\nexport fn ax_one() i32 {\n    return 1;\n}\n\n' +
          'export fn main() i32 {\n    return unsafe(c_sq(5)) - 26;\n}\n',
        'pk/csrc/sq.c': '#include "inc/k.h"\nint c_sq(int x) { return x * x + ONE(); }\n',
        'pk/csrc/inc/k.h': 'int ax_one(void);\n#define ONE() ax_one()\n',
        'bad/axiom.toml': '[package]\nname = "bad"\nversion = "0.1.0"\nc-sources = "nope"\n', 'bad/src/main.ax': '' });
      const out = path.join(dir, 'pk.wasm');
      const c = await ax(['build', 'pk', '-o', out]);
      if (c.status !== 0) return `the package: ${c.stdout}${c.stderr}`;
      const r = spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8' });
      if (r.status !== 0) return `the package's program: exit ${r.status} ${r.stderr}`;
      const b = await ax(['build', 'bad']);
      return b.status === 1 && /c-sources = "\.\.\." must name a directory/.test(b.stderr) ? null : `bad: ${b.status} ${b.stderr}`;
    },
    'C: C and Axiom built for Windows and macOS': async () => {
      fs.mkdirSync(dir, { recursive: true });  // (run alone, --filter: no other case made it)
      // the c/mix programs, built (not run: that needs the systems)
      for (const d of cMixDirs) {
        const axMain = fs.existsSync(path.join(d, 'main.ax'));
        const main = path.join(d, axMain ? 'main.ax' : 'main.c');
        const src = fs.readFileSync(main, 'utf8');
        if (/expect-error|linux-only|windows-only|wasm-only/.test(src)) continue;
        const others = fs.readdirSync(d).filter((n) => n !== path.basename(main) && (n.endsWith('.c') || n.endsWith('.s') || n.endsWith('.S') || (!axMain && n.endsWith('.ax')))).map((n) => path.join(d, n));
        const uses = [...src.matchAll(/(?:\/\/ |\/\* )uses: (.*?)(?: \*\/)?$/gm)].flatMap((m) => m[1].trim().split(/\s+/)).map((x) => path.resolve(d, x));
        const flags = [...src.matchAll(/(?:\/\/ |\/\* )flags: (.*?)(?: \*\/)?$/gm)].flatMap((m) => m[1].trim().split(/\s+/));
        for (const t of ['aarch64-macos', 'x86_64-windows']) {
          const out = path.join(dir, `mix-${path.basename(d)}-${t}`);
          const c = await ax(['build', main, ...others, ...uses, ...flags, `--target=${t}`, '--pdb=off', '-o', out]);
          if (c.status !== 0) return `${path.basename(d)} for ${t}: status ${c.status} ${c.signal || ""} ${c.error || ""} ${c.stdout}${c.stderr}`;
          const bytes = fs.readFileSync(out);
          if (t === 'aarch64-macos') {
            const m = checkMachO(bytes);
            if (m.errs.length) return `${path.basename(d)}: ${m.errs.join('\n')}`;
          } else if (bytes.readUInt16LE(0) !== 0x5a4d) return `${path.basename(d)}: not a PE file`;
        }
      }
      return null;
    },
    'C: Windows: data of a DLL, and unwinding with a variable length array': async () => {
      // (ntdll.dll's objects: the system's C library, which has others, is not linked)
      write({ 'dll.c': 'extern unsigned short NlsAnsiCodePage;\nextern unsigned char NlsMbCodePageTag;\nint get(void) { return NlsAnsiCodePage; }\n' +
          'unsigned short *where(void) { return &NlsAnsiCodePage; }\nint main(void) { return (get() == *where()) + 2 * NlsMbCodePageTag; }\n',
        'dllinit.c': 'extern unsigned short NlsAnsiCodePage;\nunsigned short *p = &NlsAnsiCodePage;\nint main(void) { return *p; }\n',
        'vla.c': 'int use(volatile int *p, int n);\ndouble dbl(double *p);\n' +
          'int f(int n, double x) {\n    int a[n];\n    double y = x * 2;\n    for (int i = 0; i < n; i++) a[i] = i;\n' +
          '    int r = use(a, n);\n    int b[n + r];\n    b[0] = r;\n    return r + (int)(dbl(&y) + x) + use(b, 1);\n}\n' +
          'int use(volatile int *p, int n) { int s = 0; for (int i = 0; i < n; i++) s += p[i]; return s; }\n' +
          'double dbl(double *p) { return *p * 2; }\nint main(void) { return f(10, 1.5) & 0xff; }\n' });
      const out = path.join(dir, 'dll.exe');
      let c = await ax(['build', 'dll.c', '--target=x86_64-windows', '--pdb=off', '-O2', '-o', out]);
      if (c.status !== 0) return `dll.c: ${c.stdout}${c.stderr}`;
      const pe = peImports(fs.readFileSync(out));
      for (const n of ['NlsAnsiCodePage', 'NlsMbCodePageTag']) if (!(pe['ntdll.dll'] || []).includes(n)) return `dll.c: no import of ${n}: ${JSON.stringify(pe)}`;
      if (pe['msvcrt.dll']) return `dll.c: imports from msvcrt.dll: ${JSON.stringify(pe)}`;
      c = await ax(['build', 'dllinit.c', '--target=x86_64-windows', '--format=agent-json', '-o', out]);
      if (c.status !== 1 || !(codes(c) || []).includes('e:C3067')) return `dllinit.c: ${c.stdout}${c.stderr}`;
      for (const o of ['-O0', '-O2']) {
        c = await ax(['build', 'vla.c', '--target=x86_64-windows', '--pdb=off', o, '-o', out]);
        if (c.status !== 0) return `vla.c ${o}: ${c.stdout}${c.stderr}`;
        const p = checkDynUnwind(fs.readFileSync(out));
        if (p) return `vla.c ${o}: ${p}`;
      }
      return null;
    },
    'C: Windows: undefined capitalized symbol fails to link': async () => {
      write({ 'badwin.c': 'extern void TotallyFakeCapitalizedSym(void);\nint main(void) { TotallyFakeCapitalizedSym(); return 0; }\n' });
      const out = path.join(dir, 'badwin.exe');
      const c = await ax(['build', 'badwin.c', '--target=x86_64-windows', '--pdb=off', '-o', out]);
      return c.status !== 0 ? null : 'unexpectedly linked executable referencing undefined capitalized symbol';
    },
    'C: Linux ELF: PT_GNU_RELRO, BIND_NOW, bucketed .hash, and linear glob_match': async () => {
      if (!native || execWrap.length || process.env.AXIOM_NATIVE_TARGET || process.platform !== 'linux') {
        return { skip: true, reason: 'run on this Linux machine only' };
      }
      write({
        'dyn.c': '#include <stdio.h>\nint main(void) { puts("relro-ok"); return 0; }\n',
        'evil.ver': 'VER_1 {\n  global:\n    *a*a*a*a*a*a*a*a*a*a*a*a*a*a*b;\n    exp_one;\n    exp_two;\n    exp_three;\n  local: *;\n};\n',
        'lib.c': 'int aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa(void) { return 1; }\nint exp_one(void) { return 1; }\n' +
          'int exp_two(void) { return 2; }\nint exp_three(void) { return 3; }\n',
      });
      const checkElf = (file, checkHashBuckets) => {
        const b = fs.readFileSync(file);
        if (b.readUInt32BE(0) !== 0x7f454c46) return `${file}: not ELF`;
        const phoff = Number(b.readBigUInt64LE(32)), phent = b.readUInt16LE(54), phnum = b.readUInt16LE(56);
        let hasRelro = false;
        for (let k = 0; k < phnum; k++) {
          const p = phoff + phent * k;
          if (b.readUInt32LE(p) === 0x6474e552 && b.readBigUInt64LE(p + 40) > 0n) hasRelro = true;
        }
        if (!hasRelro) return `${file}: missing PT_GNU_RELRO`;
        const shoff = Number(b.readBigUInt64LE(40)), shent = b.readUInt16LE(58), shnum = b.readUInt16LE(60);
        let bindNow = false, nbucket = 0, nchain = 0;
        for (let k = 0; k < shnum; k++) {
          const s = shoff + shent * k, ty = b.readUInt32LE(s + 4);
          const off = Number(b.readBigUInt64LE(s + 24)), size = Number(b.readBigUInt64LE(s + 32));
          if (ty === 6) {
            for (let q = off; q + 16 <= off + size; q += 16) {
              const tag = b.readBigUInt64LE(q), val = b.readBigUInt64LE(q + 8);
              if (tag === 0n) break;
              if ((tag === 30n && (val & 8n) !== 0n) || (tag === 0x6ffffffbn && (val & 1n) !== 0n)) bindNow = true;
            }
          } else if (ty === 5 && size >= 8) {
            nbucket = b.readUInt32LE(off);
            nchain = b.readUInt32LE(off + 4);
          }
        }
        if (!bindNow) return `${file}: missing DF_BIND_NOW / DF_1_NOW`;
        if (checkHashBuckets && nchain > 2 && nbucket <= 1) return `${file}: degenerate .hash (nbucket=${nbucket}, nchain=${nchain})`;
        return null;
      };
      const exe = path.join(dir, 'dyn');
      let c = await ax(['build', 'dyn.c', '--c-lib=system', nativeTarget, '-o', exe]);
      if (c.status !== 0) return `dyn.c: ${c.stdout}${c.stderr}`;
      const r = spawnSync(exe, [], { encoding: 'utf8' });
      if (r.status !== 0 || r.stdout.trim() !== 'relro-ok') return `dyn run: ${r.status} ${r.stdout}${r.stderr}`;
      const e1 = checkElf(exe, false);
      if (e1) return e1;
      const so = path.join(dir, 'libevil.so');
      const t0 = process.hrtime.bigint();
      c = await ax(['build', 'lib.c', '--emit=shared', '--c-freestanding', nativeTarget, '--version-script=evil.ver', '-o', so]);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (c.status !== 0) return `libevil.so: ${c.stdout}${c.stderr}`;
      if (ms > 10000) return `version script glob_match took too long: ${ms.toFixed(0)} ms`;
      const e2 = checkElf(so, true);
      if (e2) return e2;
      return null;
    },
    'C: native stack traces through C functions': async () => {
      if (!native || execWrap.length || process.env.AXIOM_NATIVE_TARGET || (process.platform !== 'linux' && process.platform !== 'darwin')) return { skip: true, reason: 'run on this Linux or macOS machine only' };
      write({ 'crash.c': 'static int deref(int *p) {\n    return *p;\n}\nstatic int middle(int *p) {\n    return deref(p) + 1;\n}\n' +
        'int main(void) {\n    int *volatile q = 0;\n    return middle(q);\n}\n' });
      const out = path.join(dir, 'crash');
      const c = await ax(['build', 'crash.c', '-O0', nativeTarget, '-o', out]);
      if (c.status !== 0) return `build: ${c.stdout}${c.stderr}`;
      const r = spawnSync(out, [], { encoding: 'utf8' });
      return /at deref\n\s+at middle \(crash\.c:5:12\)\n\s+at main \(crash\.c:9:12\)/.test(r.stderr) ? null : `the trace:\n${r.stderr}`;
    },
    // --unwind-tables=off: no call frame information for the compiler's
    // functions or the linker's stubs (no .eh_frame, no PT_GNU_EH_FRAME in
    // a program of the compiler's code only, none in an object), and the
    // program's own traces as before (they walk the frame pointers).
    'C: native stack traces with --unwind-tables=off': async () => {
      if (!native || execWrap.length || process.env.AXIOM_NATIVE_TARGET || process.platform !== 'linux') return { skip: true, reason: 'run on this Linux machine only' };
      write({ 'crash3.c': 'static int deref(int *p) {\n    return *p;\n}\nstatic int middle(int *p) {\n    return deref(p) + 1;\n}\n' +
        'int main(void) {\n    int *volatile q = 0;\n    return middle(q);\n}\n' });
      const out = path.join(dir, 'crash3');
      for (const o of ['-O0', '-O2']) {
        const c = await ax(['build', 'crash3.c', o, nativeTarget, '--unwind-tables=off', '-o', out]);
        if (c.status !== 0) return `build: ${c.stdout}${c.stderr}`;
        const d = fs.readFileSync(out);
        if (loadImage(d).sections.has('.eh_frame')) return `${o}: an .eh_frame`;
        const phoff = Number(d.readBigUInt64LE(32)), phnum = d.readUInt16LE(56);
        for (let k = 0; k < phnum; k++) if (d.readUInt32LE(phoff + 56 * k) === 0x6474e550) return `${o}: a PT_GNU_EH_FRAME`;
        const r = spawnSync(out, [], { encoding: 'utf8' });
        if (o === '-O0' && !/at deref\n\s+at middle \(crash3\.c:5:12\)\n\s+at main \(crash3\.c:9:12\)/.test(r.stderr)) return `the trace:\n${r.stderr}`;
        // (-O2: the trace of the build with the tables)
        const on = await ax(['build', 'crash3.c', o, nativeTarget, '-o', `${out}-on`]);
        if (on.status !== 0) return `build: ${on.stdout}${on.stderr}`;
        const ron = spawnSync(`${out}-on`, [], { encoding: 'utf8' });
        if (!/crash:/.test(r.stderr) || r.stderr !== ron.stderr) return `${o}: the trace:\n${r.stderr}\nwith the tables:\n${ron.stderr}`;
      }
      const obj = path.join(dir, 'crash3.o');
      const c = await ax(['build', 'crash3.c', '-O2', nativeTarget, '--unwind-tables=off', '--emit=obj', '-o', obj]);
      if (c.status !== 0) return `build: ${c.stdout}${c.stderr}`;
      if (loadImage(fs.readFileSync(obj)).sections.has('.eh_frame')) return 'the object has an .eh_frame';
      return null;
    },
    // At -O2 the frames that exist are all there, with the calls inlined
    // into them (their call-site records carry the inlining, and say which
    // function each was inlined into): here deep, tailer and early are
    // inlined into main, and the crash is in a function reached by an
    // indirect call, which names it only so. (The C main may itself be
    // inlined into the runtime's.)
    'C: native stack traces through C functions at -O2': async () => {
      if (!native || execWrap.length || process.env.AXIOM_NATIVE_TARGET || (process.platform !== 'linux' && process.platform !== 'darwin')) return { skip: true, reason: 'run on this Linux or macOS machine only' };
      write({ 'crash2.c': 'static int *volatile gp;\nstatic volatile int sink;\nint leafcrash(int x) {\n    return *gp + x;\n}\n' +
        'static int (*volatile leafp)(int) = leafcrash;\nint early(int *p, int x) {\n    if (!p) {\n        return leafp(x) + 1;\n' +
        '    }\n    return *p;\n}\nint tailer(int x) {\n    sink = x;\n    return early(0, x + 1);\n}\n' +
        'int deep(int n) {\n    return n + tailer(n);\n}\nint main(int argc, char **argv) {\n    (void)argv;\n' +
        '    return deep(argc + 2);\n}\n' });
      const out = path.join(dir, 'crash2');
      const c = await ax(['build', 'crash2.c', '-O2', nativeTarget, '-o', out]);
      if (c.status !== 0) return `build: ${c.stdout}${c.stderr}`;
      const r = spawnSync(out, [], { encoding: 'utf8' });
      return /at <indirect call>\n\s+at early \(crash2\.c:9:16\) \(inlined into tailer\)\n\s+at tailer \(crash2\.c:15:12\) \(inlined into deep\)\n\s+at deep \(crash2\.c:18:16\) \(inlined into main\)\n\s+at main \(crash2\.c:22:12\)(?: \(inlined into main\))?\n/.test(r.stderr) ? null : `the trace:\n${r.stderr}`;
    },
    // WebAssembly: C's calls push their records on the shadow stack, as
    // Axiom's do, and the optimizer's inlining keeps them: the C frames are
    // in a trap's trace at -O0 and -O2.
    'C: WebAssembly stack traces through C functions': async () => {
      if (native && process.env.AXIOM_NATIVE_TARGET) return { skip: true, reason: 'cross native run' };
      write({ 'crash3.c': 'static volatile int zero = 0;\nstatic int divide(int *p) {\n    return *p / zero;\n}\n' +
        'static int middle(int k) {\n    int x = k;\n    return divide(&x) + 1;\n}\nint main(void) {\n    return middle(3) + 2;\n}\n' });
      for (const o of ['-O0', '-O2']) {
        const out = path.join(dir, `crash3${o}.wasm`);
        const c = await ax(['build', 'crash3.c', o, '--target=wasm32', '-o', out]);
        if (c.status !== 0) return `build ${o}: ${c.stdout}${c.stderr}`;
        const r = spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8' });
        if (!/at divide\n\s+at middle \(crash3\.c:7:12\)\n\s+at main \(crash3\.c:10:12\)\n/.test(r.stderr)) return `the trace (${o}):\n${r.stderr}`;
      }
      // after a longjmp, the records of the calls it left are gone
      // (setjmp keeps the shadow stack's depth: c/cgen_sjlj.ax)
      write({ 'crash4.c': '#include <setjmp.h>\nstatic jmp_buf env;\nstatic volatile int zero = 0;\n' +
        'static void thrower(int n) {\n    if (n > 0) {\n        thrower(n - 1);\n    }\n    longjmp(env, 1);\n}\n' +
        'static int divide(int k) {\n    return k / zero;\n}\nint main(void) {\n    if (setjmp(env) == 0) {\n' +
        '        thrower(5);\n        return 1;\n    }\n    return divide(3) + 2;\n}\n' });
      for (const o of ['-O0', '-O2']) {
        const out = path.join(dir, `crash4${o}.wasm`);
        const c = await ax(['build', 'crash4.c', o, '--target=wasm32', '--features=+exception-handling', '-o', out]);
        if (c.status !== 0) return `build ${o}: ${c.stdout}${c.stderr}`;
        const r = spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8' });
        if (!/at divide\n\s+at main \(crash4\.c:18:12\)\n\s+at main \(std\/internal\/runtime\/c_start\.ax:\d+:\d+\)\n$/.test(r.stderr)) {
          return `the trace after longjmp (${o}):\n${r.stderr}`;
        }
      }
      return null;
    },
    // With line tables (-g, --debug-info=lines) the innermost frame shows
    // the faulting instruction's line too (the frame table's line rows:
    // cmd/axiom/src/ftab.ax), also where no call was recorded (all of the
    // program inlined into main at -O2), with the functions inlined there
    // as frames of their own; the code is the same.
    'C: native stack traces with the faulting line (-g)': async () => {
      if (!native || execWrap.length || process.env.AXIOM_NATIVE_TARGET || (process.platform !== 'linux' && process.platform !== 'darwin')) return { skip: true, reason: 'run on this Linux or macOS machine only' };
      write({ 'crash.c': 'static int deref(int *p) {\n    return *p;\n}\nstatic int middle(int *p) {\n    return deref(p) + 1;\n}\n' +
        'int main(void) {\n    int *volatile q = 0;\n    return middle(q);\n}\n',
        'crash2.c': 'static int *volatile gp;\nstatic volatile int sink;\nint leafcrash(int x) {\n    return *gp + x;\n}\n' +
        'static int (*volatile leafp)(int) = leafcrash;\nint early(int *p, int x) {\n    if (!p) {\n        return leafp(x) + 1;\n' +
        '    }\n    return *p;\n}\nint tailer(int x) {\n    sink = x;\n    return early(0, x + 1);\n}\n' +
        'int deep(int n) {\n    return n + tailer(n);\n}\nint main(int argc, char **argv) {\n    (void)argv;\n' +
        '    return deep(argc + 2);\n}\n' });
      const out = path.join(dir, 'crash-g');
      const cases = [['crash.c', ['-O0', '-g'], /at deref \(crash\.c:2\)\n\s+at middle \(crash\.c:5:12\)\n\s+at main \(crash\.c:9:12\)/],
        ['crash.c', ['-O0', '--debug-info=lines'], /at deref \(crash\.c:2\)\n\s+at middle \(crash\.c:5:12\)/],
        // (the faulting load is deref's, or folded into middle's addition)
        ['crash.c', ['-O2', '-g'], /stack trace \(innermost first\):\n\s+at (deref \(crash\.c:2\) \(inlined into middle\)\n\s+at )?middle \(crash\.c:5\) \(inlined into main\)\n\s+at main \(crash\.c:9\) \(inlined into main\)\n/],
        ['crash.c', ['-O2', '--debug-info=lines'], /stack trace \(innermost first\):\n\s+at (deref \(crash\.c:2\) \(inlined into middle\)\n\s+at )?middle \(crash\.c:5\) \(inlined into main\)\n\s+at main \(crash\.c:9\) \(inlined into main\)\n/],
        ['crash2.c', ['-O2', '-g'], /at leafcrash \(crash2\.c:4\)\n\s+at early \(crash2\.c:9:16\) \(inlined into tailer\)\n/]];
      for (const [src, flags, want] of cases) {
        const c = await ax(['build', src, ...flags, nativeTarget, '-o', out]);
        if (c.status !== 0) return `build: ${c.stdout}${c.stderr}`;
        const r = spawnSync(out, [], { encoding: 'utf8' });
        if (!want.test(r.stderr)) return `${src} ${flags.join(' ')}: the trace:\n${r.stderr}`;
      }
      return null;
    },
  };
}

// A C program as an object and as IR: the start-up's module with the unit in it.
await section('C programs', {
  '--emit=ir and --emit=obj': async () => {
    const f = path.join(cRunDir, 'funcs.c');
    const inc = `-I${path.join(root, 'cmd/axiom/internal/tests/c')}`;
    const ir = path.join(tmp, 'c-emit.ir'), obj = path.join(tmp, 'c-emit.o');
    let c = await spawnAsync(compiler, ['build', f, inc, '--emit=ir', '-o', ir, ...targetFlags], { encoding: 'utf8' });
    if (c.status !== 0) return `--emit=ir failed:\n${c.stdout}${c.stderr}`;
    const text = fs.readFileSync(ir, 'utf8');
    for (const fn of ['@__axiom_c_main(', '@axiom.c.main(', '@old(']) if (!text.includes(fn)) return `the IR has no ${fn}`;
    c = await spawnAsync(compiler, ['build', f, inc, '--emit=obj', '-o', obj, ...targetFlags], { encoding: 'utf8' });
    if (c.status !== 0) return `--emit=obj failed:\n${c.stdout}${c.stderr}`;
    return fs.statSync(obj).size > 0 ? null : 'an empty object';
  },
  // Compile time of one long function (the bodies of the intrinsics' compile
  // test in one block: constants shared across it, results whose addresses
  // are taken): eight times as long costs well under the square of that at
  // -O2 (it was about forty times: the register allocator's splitting, the
  // stack slots' colouring and the end of restrict scopes walked the whole
  // function for each value, slot or scope). Best of two of each.
  'compile time of a long function': async () => {
    const src = fs.readFileSync(path.join(cRunDir, 'intrin_x86_compile.c'), 'utf8');
    const bodies = [...src.matchAll(/\nvoid __t\d+\(void\) \{\n([\s\S]*?)\n\}/g)].map((m) => m[1]);
    const head = src.slice(0, src.indexOf('\nvoid __t0(void)'));
    const flags = (src.match(/\/\* flags: (.*?) \*\//) || ['', ''])[1].split(/\s+/).filter((x) => x);
    const time = async (n) => {
      const f = path.join(tmp, `c-long-${n}.c`);
      const body = Array.from({ length: n }, (_, k) => `{\n${bodies[(k * 7) % bodies.length]}\n}\n`).join('');
      fs.writeFileSync(f, `${head}\nvoid big(void) {\n${body}}\n`);
      // (the best of 3: on a loaded machine one run can take twice as long)
      let best = Infinity;
      for (let k = 0; k < 3; k++) {
        const t0 = process.hrtime.bigint();
        const c = await spawnAsync(compiler, ['build', f, `-I${path.join(root, 'cmd/axiom/internal/tests/c')}`, '--emit=obj',
          '--target=x86_64', '-O2', ...flags, '-o', f.replace(/\.c$/, '.o')], { encoding: 'utf8', timeout: compileTimeout });
        if (c.status !== 0) throw new Error(`build failed:\n${c.stdout}${c.stderr}`.slice(0, 2000));
        best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
      }
      return best;
    };
    // (8 times the blocks: a quadratic pass would take about 64 times as long;
    // a linear compiler measures from 12 to 27 times on a shared machine)
    const t1 = await time(300), t8 = await time(2400);
    return t8 < 36 * t1 ? null : `300 blocks: ${t1.toFixed(0)} ms, 2400: ${t8.toFixed(0)} ms`;
  },
  // (C's attribute visibility in the ELF object's symbols: hidden and
  // internal are STV_HIDDEN, protected and default STV_DEFAULT)
  // Sections (docs/c.md, "Code in sections"): --gc-sections leaves out
  // what nothing refers to; a COFF COMDAT section's selection is honoured
  // ("no duplicates": a second copy is an error, "any": one is kept).
  // Separately compiled modules (--units=module): each function in a
  // section of its own and the link's garbage collection on by default,
  // which leaves out what the program does not use (--no-gc-sections keeps
  // it) and the .eh_frame entries of what it leaves out.
  'sections: --units=module leaves out what the program does not use (its cached objects packed)': async () => {
    const d = path.join(tmp, 'units-gc');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'gcu_a.ax'), 'pub fn twice[T: Int](x: T) T {\n    return x + x;\n}\n\npub fn used(x: i32) i32 {\n' +
      '    return twice(x) + 1;\n}\n\npub fn gcu_unused(x: i32) i32 {\n    return x * 7;\n}\n');
    fs.writeFileSync(path.join(d, 'main.ax'), 'import "std/fmt" as fmt;\nimport "gcu_a.ax" as a;\n\nexport fn main() i32 {\n' +
      '    let n = a.used(20) + a.twice(@as(i32, 1));\n    fmt.print("{}\\n", [fmt.int(n)]) catch return 1;\n    return 0;\n}\n');
    const env = { ...process.env, AXIOM_CACHE: path.join(d, 'cache') };
    const sizes = [];
    for (const gc of [true, false]) {
      const exe = path.join(d, gc ? 'gc' : 'nogc');
      const c = await spawnAsync(compiler, ['build', path.join(d, 'main.ax'), '--target=x86_64', '-O0', '--units=module',
        ...(gc ? [] : ['--no-gc-sections']), '-o', exe], { encoding: 'utf8', env });
      if (c.status !== 0) return `the build failed:\n${c.stdout}${c.stderr}`;
      const img = loadImage(fs.readFileSync(exe));
      const has = (n) => img.funcs.some((f) => f.name.endsWith(n));
      if (has('gcu_a.gcu_unused') === gc) return `gcu_unused ${gc ? 'kept' : 'left out with --no-gc-sections'}`;
      if (!has('gcu_a.used')) return 'no gcu_a.used';
      const e = checkEhFrame(img, null);
      if (e.errs.length) return `.eh_frame: ${e.errs.join('\n')}`;
      // (an FDE of code left out would describe the place of its own
      // unrelocated field: outside the code)
      const lo = Math.min(...img.funcs.map((f) => f.addr)), hi = Math.max(...img.funcs.map((f) => f.addr + f.size));
      const stray = readEhFrame(img).filter((f) => f.low < lo || f.low >= hi);
      if (gc && stray.length) return `${stray.length} FDEs of code left out (the first at 0x${stray[0].low.toString(16)})`;
      sizes.push(fs.statSync(exe).size);
      if (native && process.arch === 'x64') {
        const r = spawnSync(exe, [], { encoding: 'utf8' });
        if (r.stdout !== '43\n') return `the program printed ${JSON.stringify(r.stdout)}`;
      }
    }
    // (the cached objects are packed: elfpack.ax)
    const objs = fs.readdirSync(path.join(d, 'cache', 'obj')).filter((n) => n.endsWith('.o'));
    const raw = objs.filter((n) => !fs.readFileSync(path.join(d, 'cache', 'obj', n)).subarray(0, 8).equals(Buffer.from('\x7fAXPACK1', 'latin1')));
    if (!objs.length || raw.length) return `cached objects not packed: ${raw.join(', ') || 'none cached'}`;
    return sizes[0] * 1.5 < sizes[1] ? null : `${sizes[0]} bytes with the garbage collection, ${sizes[1]} without`;
  },
  'sections: --function-sections, --gc-sections and COMDAT selections': async () => {
    // (an object's: what a program's own units do not reach is never compiled)
    const f = path.join(tmp, 'c-gc.c'), lib = path.join(tmp, 'c-gcl.c'), exe = path.join(tmp, 'c-gc'), obj = path.join(tmp, 'c-gc.o');
    fs.writeFileSync(lib, 'int gc_dead_fn(int x) { return x * 3; }\nint gc_dead_data[100] = {1};\nint gc_live_fn(int x) { return x + 1; }\n');
    fs.writeFileSync(f, '#include <stdio.h>\nint gc_live_fn(int x);\nint main(void) { printf("%d\\n", gc_live_fn(1)); return 0; }\n');
    const lo = await spawnAsync(compiler, ['build', lib, '--target=x86_64', '--function-sections', '--data-sections', '--emit=obj', '-o', obj], { encoding: 'utf8' });
    if (lo.status !== 0) return `--emit=obj failed:\n${lo.stdout}${lo.stderr}`;
    const syms = (file) => {
      const b = fs.readFileSync(file);
      const shoff = Number(b.readBigUInt64LE(0x28)), shentsize = b.readUInt16LE(0x3a), shnum = b.readUInt16LE(0x3c);
      const sh = (k) => { const o = shoff + k * shentsize; return { name: b.readUInt32LE(o), type: b.readUInt32LE(o + 4), off: Number(b.readBigUInt64LE(o + 0x18)), size: Number(b.readBigUInt64LE(o + 0x20)), link: b.readUInt32LE(o + 0x28) }; };
      const names = new Set(), secs = [];
      const shstr = sh(b.readUInt16LE(0x3e));
      for (let k = 0; k < shnum; k++) {
        const s = sh(k);
        secs.push(b.toString('latin1', shstr.off + s.name, b.indexOf(0, shstr.off + s.name)));
        if (s.type !== 2) continue;
        const str = sh(s.link);
        for (let o = s.off; o < s.off + s.size; o += 24) {
          const n = b.readUInt32LE(o);
          names.add(b.toString('latin1', str.off + n, b.indexOf(0, str.off + n)));
        }
      }
      return { names, secs };
    };
    for (const gc of [false, true]) {
      const c = await spawnAsync(compiler, ['build', f, obj, '--target=x86_64', ...(gc ? ['--gc-sections'] : []), '-o', exe], { encoding: 'utf8' });
      if (c.status !== 0) return `the build failed:\n${c.stdout}${c.stderr}`;
      const y = syms(exe).names;
      for (const n of ['gc_dead_fn', 'gc_dead_data']) if (y.has(n) === gc) return `${n} ${gc ? 'kept with' : 'left out without'} --gc-sections`;
      for (const n of ['main', 'gc_live_fn']) if (!y.has(n)) return `no ${n}${gc ? ' with --gc-sections' : ''}`;
      if (native && process.arch === 'x64') {
        const r = spawnSync(exe, [], { encoding: 'utf8' });
        if (r.stdout !== '2\n') return `the program printed ${JSON.stringify(r.stdout)}`;
      }
    }
    const secs = syms(obj).secs;
    for (const n of ['.text.gc_dead_fn', '.text.gc_live_fn', '.data.gc_dead_data']) if (!secs.includes(n)) return `no section ${n} in the object: ${secs.join(' ')}`;
    // COFF: two objects' "no duplicates" COMDAT sections of one function
    const dup = path.join(tmp, 'c-dup.c'), m = path.join(tmp, 'c-dupm.c');
    fs.writeFileSync(dup, 'int dup_fn(int x) { return x + 2; }\n');
    fs.writeFileSync(m, 'int dup_fn(int x);\nint main(void) { return dup_fn(-2); }\n');
    const objs = [];
    for (const k of [1, 2]) {
      const ok = path.join(tmp, `c-dup${k}.obj`);
      const r = await spawnAsync(compiler, ['build', dup, '--target=x86_64-windows', '--function-sections', '--emit=obj', '-o', ok], { encoding: 'utf8' });
      if (r.status !== 0) return `--emit=obj (COFF) failed:\n${r.stdout}${r.stderr}`;
      objs.push(ok);
    }
    const l = await spawnAsync(compiler, ['build', m, ...objs, '--target=x86_64-windows', '-o', path.join(tmp, 'c-dup.exe')], { encoding: 'utf8' });
    if (l.status === 0 || !/dup_fn.*COMDAT section that may not have copies/.test(l.stderr)) return `two copies of a "no duplicates" COMDAT section: ${l.status === 0 ? 'linked' : l.stderr}`;
    const one = await spawnAsync(compiler, ['build', m, objs[0], '--target=x86_64-windows', '-o', path.join(tmp, 'c-dup.exe')], { encoding: 'utf8' });
    if (one.status !== 0) return `one copy:\n${one.stdout}${one.stderr}`;
    // COFF: the destructors' .CRT$XT* names order them as the C runtime
    // runs them (forward): the plain one, then by decreasing priority
    const dt = path.join(tmp, 'c-dtors.c'), dto = path.join(tmp, 'c-dtors.obj');
    fs.writeFileSync(dt, '__attribute__((destructor(150))) static void d150(void) {}\n__attribute__((destructor)) static void dd(void) {}\n' +
      '__attribute__((destructor(200))) static void d200(void) {}\n__attribute__((constructor(150))) static void c150(void) {}\n');
    const dr = await spawnAsync(compiler, ['build', dt, '--c-std=gnu17', '--target=x86_64-windows', '--emit=obj', '-o', dto], { encoding: 'utf8' });
    if (dr.status !== 0) return `--emit=obj (COFF) failed:\n${dr.stdout}${dr.stderr}`;
    const cb = fs.readFileSync(dto), nsec = cb.readUInt16LE(2), opt = cb.readUInt16LE(16);
    const crt = [];
    for (let k = 0; k < nsec; k++) {
      let n = cb.toString('latin1', 20 + opt + 40 * k, 20 + opt + 40 * k + 8).replace(/\0+$/, '');
      if (n.startsWith('/')) {  // (a long name: in the string table, after the symbols)
        const st = cb.readUInt32LE(8) + 18 * cb.readUInt32LE(12) + Number(n.slice(1));
        n = cb.toString('latin1', st, cb.indexOf(0, st));
      }
      if (n.startsWith('.CRT$')) crt.push(n);
    }
    const wantCrt = ['.CRT$XCT00150', '.CRT$XTT00000', '.CRT$XTT65335', '.CRT$XTT65385'];
    if (crt.sort().join(' ') !== wantCrt.join(' ')) return `the .CRT$ sections: ${crt.join(' ')}, not ${wantCrt.join(' ')}`;
    return null;
  },
  // WebAssembly objects' constructors (the linking section's INIT_FUNCS):
  // this compiler's and clang's, run by priority before main by the
  // compiler's linker (__wasm_call_ctors), the destructors (registered
  // with atexit) after it; and this compiler's run so by wasm-ld too.
  'WebAssembly: the constructors of objects (INIT_FUNCS)': async () => {
    if (native) return { skip: true, reason: 'WebAssembly' };
    const d = path.join(tmp, 'wasm-ctors');
    fs.mkdirSync(d, { recursive: true });
    const w = (n, t) => { fs.writeFileSync(path.join(d, n), t); return path.join(d, n); };
    const oc = w('oc.c', '#include <stdio.h>\n__attribute__((constructor(200))) static void c200(void) { puts("ctor 200"); }\n' +
      '__attribute__((constructor)) static void cdef(void) { puts("ctor default"); }\n' +
      '__attribute__((constructor(150))) static void c150(void) { puts("ctor 150"); }\n' +
      '__attribute__((destructor(150))) static void d150(void) { puts("dtor 150"); }\n' +
      '__attribute__((destructor)) static void ddef(void) { puts("dtor default"); }\nint oc_val(void) { return 7; }\n');
    const m = w('m.c', '#include <stdio.h>\nint oc_val(void);\n__attribute__((constructor(170))) static void m170(void) { puts("main ctor 170"); }\n' +
      'int main(void) { printf("main %d\\n", oc_val()); return 0; }\n');
    const o = path.join(d, 'oc.o'), exe = path.join(d, 'm.wasm');
    let r = await spawnAsync(compiler, ['build', oc, '--c-std=gnu17', '--emit=obj', '-o', o], { encoding: 'utf8' });
    if (r.status !== 0) return `--emit=obj failed:\n${r.stdout}${r.stderr}`;
    r = await spawnAsync(compiler, ['build', m, o, '--c-std=gnu17', '-o', exe], { encoding: 'utf8' });
    if (r.status !== 0) return `the build failed:\n${r.stdout}${r.stderr}`;
    const run = spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), exe], { encoding: 'utf8' });
    const want = 'ctor 150\nctor 200\nctor default\nmain ctor 170\nmain 7\ndtor default\ndtor 150\n';
    if (run.stdout !== want) return `the program printed\n${run.stdout}${run.stderr}\nnot\n${want}`;
    const wasmLd = ['wasm-ld', 'wasm-ld-18'].find((x) => spawnSync('sh', ['-c', `command -v ${x}`]).status === 0);
    if (!wasmLd) return { skip: true, reason: 'no wasm-ld (the compiler\'s own link passed)' };
    const fo = w('fo.c', 'static int order[8];\nstatic int n;\n__attribute__((constructor(200))) static void c200(void) { order[n++] = 200; }\n' +
      '__attribute__((constructor)) static void cdef(void) { order[n++] = 65535; }\n' +
      '__attribute__((constructor(150))) static void c150(void) { order[n++] = 150; }\nint get(int i) { return i < n ? order[i] : -1; }\n');
    r = await spawnAsync(compiler, ['build', fo, '--c-std=gnu17', '--c-freestanding', '--emit=obj', '-o', path.join(d, 'fo.o')], { encoding: 'utf8' });
    if (r.status !== 0) return `--emit=obj (freestanding) failed:\n${r.stdout}${r.stderr}`;
    r = await spawnAsync(wasmLd, ['--no-entry', '--export=get', '--export=__wasm_call_ctors', path.join(d, 'fo.o'), '-o', path.join(d, 'fo.wasm')], { encoding: 'utf8' });
    if (r.status !== 0) return `wasm-ld failed:\n${r.stdout}${r.stderr}`;
    const inst = await WebAssembly.instantiate(fs.readFileSync(path.join(d, 'fo.wasm')), {});
    inst.instance.exports.__wasm_call_ctors();
    const got = [0, 1, 2, 3].map((i) => inst.instance.exports.get(i)).join(' ');
    if (got !== '150 200 65535 -1') return `wasm-ld's program ran its constructors as ${got}`;
    return null;
  },
  // WebAssembly: weak references to a function and an object nothing
  // defines, in an object: null (no import of the host's), the call a
  // trap, linked by the compiler's linker and by wasm-ld.
  'WebAssembly: weak undefined references in objects': async () => {
    if (native) return { skip: true, reason: 'WebAssembly' };
    const d = path.join(tmp, 'wasm-weak');
    fs.mkdirSync(d, { recursive: true });
    const w = (n, t) => { fs.writeFileSync(path.join(d, n), t); return path.join(d, n); };
    const src = w('wk.c', 'int maybe(int) __attribute__((weak));\nextern int wd __attribute__((weak));\n' +
      'int get(void) { return (maybe == 0) * 10 + (&wd == 0); }\nint call(void) { return maybe(1); }\n');
    const o = path.join(d, 'wk.o');
    let r = await spawnAsync(compiler, ['build', src, '--c-std=gnu17', '--c-freestanding', '--emit=obj', '-o', o], { encoding: 'utf8' });
    if (r.status !== 0) return `--emit=obj failed:\n${r.stdout}${r.stderr}`;
    const m = w('m.c', '#include <stdio.h>\nint get(void);\nint main(void) { printf("%d\\n", get()); return 0; }\n');
    const exe = path.join(d, 'm.wasm');
    r = await spawnAsync(compiler, ['build', m, o, '--c-std=gnu17', '-o', exe], { encoding: 'utf8' });
    if (r.status !== 0) return `the build failed:\n${r.stdout}${r.stderr}`;
    const env = WebAssembly.Module.imports(new WebAssembly.Module(fs.readFileSync(exe))).filter((x) => x.module === 'env');
    if (env.length) return `the program imports ${env.map((x) => x.name).join(', ')} from env`;
    const run = spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), exe], { encoding: 'utf8' });
    if (run.stdout !== '11\n') return `the program printed\n${run.stdout}${run.stderr}`;
    const wasmLd = ['wasm-ld', 'wasm-ld-18'].find((x) => spawnSync('sh', ['-c', `command -v ${x}`]).status === 0);
    if (!wasmLd) return { skip: true, reason: 'no wasm-ld (the compiler\'s own link passed)' };
    r = await spawnAsync(wasmLd, ['--no-entry', '--export=get', '--export=call', o, '-o', path.join(d, 'wk.wasm')], { encoding: 'utf8' });
    if (r.status !== 0) return `wasm-ld failed:\n${r.stdout}${r.stderr}`;
    const inst = await WebAssembly.instantiate(fs.readFileSync(path.join(d, 'wk.wasm')), {});
    if (inst.instance.exports.get() !== 11) return `wasm-ld's module: get() is ${inst.instance.exports.get()}`;
    try {
      inst.instance.exports.call();
      return 'wasm-ld\'s module: the call of the weak function did not trap';
    } catch (e) {
      if (!(e instanceof WebAssembly.RuntimeError)) throw e;
    }
    return null;
  },
  'visibility in --emit=obj': async () => {
    const f = path.join(tmp, 'c-vis.c'), obj = path.join(tmp, 'c-vis.o');
    fs.writeFileSync(f, '__attribute__((visibility("hidden"))) int vis_h(void) { return 1; }\n' +
      '__attribute__((visibility("internal"))) int vis_i(void) { return 2; }\n' +
      '__attribute__((visibility("protected"))) int vis_p(void) { return 3; }\n' +
      'int vis_d(void) { return 4; }\n__attribute__((visibility("hidden"))) int vis_hd = 5;\nint vis_dd = 6;\n' +
      '#pragma GCC visibility push(hidden)\nint vis_ph(void) { return 7; }\n#pragma GCC visibility pop\n');
    const c = await spawnAsync(compiler, ['build', f, '--c-std=gnu17', '--emit=obj', '-o', obj, '--target=x86_64'], { encoding: 'utf8' });
    if (c.status !== 0) return `--emit=obj failed:\n${c.stdout}${c.stderr}`;
    const b = fs.readFileSync(obj);
    const shoff = Number(b.readBigUInt64LE(0x28)), shentsize = b.readUInt16LE(0x3a), shnum = b.readUInt16LE(0x3c);
    const sh = (k) => { const o = shoff + k * shentsize; return { type: b.readUInt32LE(o + 4), off: Number(b.readBigUInt64LE(o + 0x18)), size: Number(b.readBigUInt64LE(o + 0x20)), link: b.readUInt32LE(o + 0x28) }; };
    const other = new Map();
    for (let k = 0; k < shnum; k++) {
      const s = sh(k);
      if (s.type !== 2) continue;  // SHT_SYMTAB
      const str = sh(s.link);
      for (let o = s.off; o < s.off + s.size; o += 24) {
        const n = b.readUInt32LE(o), e = b.indexOf(0, str.off + n);
        other.set(b.toString('latin1', str.off + n, e), b[o + 5] & 3);
      }
    }
    const want = { vis_h: 2, vis_i: 2, vis_p: 3, vis_d: 0, vis_hd: 2, vis_dd: 0, vis_ph: 2 };
    for (const [n, v] of Object.entries(want)) if (other.get(n) !== v) return `${n}: visibility ${other.get(n)}, not ${v}`;
    return null;
  },
  'diagnostics at #line positions': async () => {
    const f = path.join(cRunDir, 'err_line_presumed.c');
    const c = await spawnAsync(compiler, ['build', f, '-o', path.join(tmp, 'c-line')], { encoding: 'utf8' });
    for (const want of ['gen.y:100:9: error[C3001]', 'gen.y:7:9: error[C3001]']) if (!c.stderr.includes(want)) return `no ${want} in:\n${c.stderr}`;
    const j = await spawnAsync(compiler, ['build', f, '--format=agent-json', '-o', path.join(tmp, 'c-line')], { encoding: 'utf8' });
    const d = JSON.parse(j.stdout).diagnostics[0];
    return d.span.start_line === 7 && d.presumed_file === 'gen.y' && d.presumed_line === 100 ? null : `got ${JSON.stringify(d)}`;
  },
  ...cDriverCases(),
}, { slow: true });

// `axiom test`: the standard library's and the libraries' own tests must
// pass (under the address sanitizer, axiom test's default; the core's, std/,
// also with --overflow=trap unless their flags name a mode: workstream G2),
// and the self-tests in cmd/axiom/internal/tests/testing/ must produce
// exactly the declared results.
const testTargets = native ? [nativeTarget] : [];
function dirsUnder(dir) {
  return [dir, ...fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== 'testdata').map((e) => e.name).sort()
    .flatMap((n) => dirsUnder(path.join(dir, n)))];
}
// (the core, std/, and the libraries, lib/: spec §4.1)
const coreFiles = dirsUnder(path.join(root, 'std')).flatMap(files);
const libFiles = dirsUnder(path.join(root, 'lib')).flatMap(files);
const allStdFiles = [...coreFiles, ...libFiles];
const stdSrc = new Map(allStdFiles.map((f) => [path.resolve(f), fs.readFileSync(f, 'utf8')]));
const partOwned = new Set();
const partTargets = new Map();
for (const [f, src] of stdSrc) {
  const parts = [];
  for (const m of src.matchAll(/^import\s+part\s+"([^"]+)"\s*;/gm)) {
    const p = path.resolve(path.dirname(f), m[1]);
    parts.push(p);
    partOwned.add(p);
  }
  partTargets.set(f, parts);
}
const hasTestBlock = (f) => /^test "/m.test(stdSrc.get(f) || '');
const stdFiles = allStdFiles.filter((f) => {
  const r = path.resolve(f);
  if (partOwned.has(r)) return false;
  return hasTestBlock(r) || (partTargets.get(r) || []).some(hasTestBlock);
});
const coreSet = new Set(coreFiles.map((f) => path.resolve(f)));
const runAxiomTest = async (f) => {
  const src = fs.readFileSync(f, 'utf8');
  const d = directives(src);
  if (coreSet.has(path.resolve(f)) && !d.flags.some((x) => x.startsWith('--overflow='))) d.flags.push('--overflow=trap');
  if (buildOnly) {
    // (the test binary, built and checked: --no-run)
    const out = path.join(tmp, `test-${path.relative(root, f).replace(/[/.]/g, '-')}${/windows/.test(nativeTarget) ? '.exe' : ''}`);
    const c = await spawnAsync(compiler, ['test', f, '--format=agent-json', `--no-run=${out}`, ...testTargets, ...d.flags, ...axFlags(d.flags)], { encoding: 'utf8', timeout: compileTimeout });
    if (c.status !== 0) return `the build failed (status ${c.status}):\n${c.stdout}${c.stderr}`;
    return checkBuilt(out);
  }
  const c = await spawnAsync(compiler, ['test', f, '--format=agent-json', ...testTargets, ...testTimeout, ...d.flags, ...axFlags(d.flags)], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(c.stdout); } catch { return `bad output (status ${c.status}):\n${c.stdout}${c.stderr}`; }
  const want = [...src.matchAll(/^\/\/ test-result: (.+?) \| (pass|fail)(?: \| (\S+))?(?: \| (\d+))?$/gm)];
  if (!want.length) {
    return json.status !== 'pass' ? `failures:\n${JSON.stringify(json.tests ? json.tests.filter((t) => t.status !== 'pass') : json, null, 1)}` : null;
  }
  for (const [, tname, status, code, line] of want) {
    const t = json.tests.find((x) => x.name === tname);
    if (!t) return `missing result for "${tname}"`;
    if (t.status !== status) return `"${tname}": expected ${status}, got ${t.status} ${JSON.stringify(t.failure)}`;
    if (code && t.failure.code !== code) return `"${tname}": expected code ${code}, got ${t.failure.code}`;
    if (line && t.failure.span.start_line !== Number(line)) return `"${tname}": expected line ${line}, got ${t.failure.span.start_line}`;
  }
  return json.tests.length !== want.length ? `expected ${want.length} tests, got ${json.tests.length}` : null;
};
const libDir = path.join(root, 'lib') + path.sep;
const stdOnlyFiles = stdFiles.filter((f) => !path.resolve(f).startsWith(libDir));
const libOnlyFiles = stdFiles.filter((f) => path.resolve(f).startsWith(libDir));
await section('', byFile([...stdOnlyFiles, ...files(path.join(root, 'cmd/axiom/internal/tests/testing'))], '[axiom test]', runAxiomTest), { parallel: true, buildOnly: true, note: buildNote });
await section('', byFile(libOnlyFiles, '[axiom test]', runAxiomTest), { parallel: true, buildOnly: true, note: buildNote, slow: true });

// Stack traces (spec §16.4): `// stack:` and `// errors:` lines in
// cmd/axiom/internal/tests/traces/traces.ax give the expected frames of each failing test, and
// cmd/axiom/internal/tests/traces/crash.ax must report a stack overflow with its stack.
await section('', {
  'cmd/axiom/internal/tests/traces/traces.ax [stack traces]': () => {
    const f = path.join(root, 'cmd/axiom/internal/tests/traces/traces.ax');
    const src = fs.readFileSync(f, 'utf8');
    const c = spawnSync(compiler, ['test', f, '--format=agent-json', ...testTargets, ...testTimeout, ...axFlags()], { encoding: 'utf8' });
    let json = null;
    try { json = JSON.parse(c.stdout); } catch { return `bad output (status ${c.status}):\n${c.stdout}${c.stderr}`; }
    if (!json.tests) return `no test results (status ${c.status}):\n${c.stdout}${c.stderr}`;
    const render = (frames) => frames.map((x) => (x.repeat ? `~${x.repeat}` : x.omitted ? null : x.line ? `${x.function}@${x.line}` : x.function))
      .filter((x) => x !== null).join(' ');
    // (// stack-wasm-O0: on WebAssembly below -O2, in place of that test's stack:)
    const wasmStack = new Map([...src.matchAll(/^\/\/ stack-wasm-O0: (.+?) \| (.+)$/gm)].map((m) => [m[1], m[2]]));
    const low = !extraFlags.some((a) => a === '-O2' || a === '-O3');
    for (const [, kind, tname, want0] of src.matchAll(/^\/\/ (stack|errors): (.+?) \| (.+)$/gm)) {
      const want = !native && low && kind === 'stack' && wasmStack.has(tname) ? wasmStack.get(tname) : want0;
      const t = json.tests.find((x) => x.name === tname);
      const frames = t && t.failure && (kind === 'stack' ? t.failure.stack : t.failure.error_trace);
      const got = frames ? render(frames) : '(none)';
      // (there the engine's own limit may be reached first, depending on the
      // size of its frames: the trace is then the one of the other levels)
      if (want !== want0 && got === want0.trim()) continue;
      if (got !== want.trim()) return `"${tname}" ${kind}:\n  expected ${want.trim()}\n  got      ${got}`;
    }
    return null;
  },
  'cmd/axiom/internal/tests/traces/crash.ax [crash report]': () => {
    const out = path.join(tmp, 'crash' + (native ? '' : '.wasm'));
    const b = spawnSync(compiler, ['build', path.join(root, 'cmd/axiom/internal/tests/traces/crash.ax'), '-o', out, ...targetFlags, ...axFlags()], { encoding: 'utf8' });
    if (b.status !== 0) return `build failed: ${b.stdout}${b.stderr}`;
    // (a timeout: a recursion turned into a loop never overflows)
    const r = native ? spawnExe(out, [], { encoding: 'utf8', timeout: 60000 })
      : spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8', timeout: 60000 });
    const want = [/trap T0008 \(stack exhausted\)/, /stack trace \(innermost first\):/, /at forever \((?:\S*\/)?tests\/traces\/crash\.ax:4:12\)/,
      /the frame above repeats 255 more times/, /\.\.\. \d+ more frames/];
    for (const w of want) if (!w.test(r.stderr)) return `stderr lacks ${w}:\n${r.stderr}`;
    return r.status === 0 ? 'the program exited normally' : null;
  },
  // The Linux run time's exports that std calls are linked into a program
  // that refers to them (cgrt.ax, lazy_runtime; the link's unreferenced sections
  // in a program of separate units): cmd/axiom/internal/tests/size/plain.ax has no
  // resolver, resolves.ax has it, and it works.
  'cmd/axiom/internal/tests/size [the run time linked when used]': () => {
    if (!native || process.platform !== 'linux') return { skip: true, reason: 'the Linux run time (--native on Linux)' };
    const build = (name) => {
      const out = path.join(tmp, 'size-' + name);
      const b = spawnSync(compiler, ['build', path.join(root, `cmd/axiom/internal/tests/size/${name}.ax`), '-o', out, ...targetFlags, ...axFlags()], { encoding: 'utf8' });
      return b.status !== 0 ? { err: `${name}.ax: build failed: ${b.stdout}${b.stderr}` } : { out, bytes: fs.readFileSync(out) };
    };
    const plain = build('plain');
    if (plain.err) return plain.err;
    const pr = spawnExe(plain.out, [], { encoding: 'utf8', timeout: 60000 });
    if (pr.status !== 0) return `plain.ax exited with ${pr.status}: ${pr.stderr}`;
    const res = build('resolves');
    if (res.err) return res.err;
    // (by size: a name may stay in the string table without its function)
    if (plain.bytes.length * 2 > res.bytes.length) return `plain.ax (${plain.bytes.length} bytes) is not half the size of resolves.ax (${res.bytes.length} bytes): linked with the resolver?`;
    const rr = spawnExe(res.out, [], { encoding: 'utf8', timeout: 60000 });
    return rr.status !== 0 ? `resolves.ax exited with ${rr.status}: ${rr.stderr}` : null;
  },
}, { timed: false });

// The address sanitizer (spec §16.8): the programs in cmd/axiom/internal/tests/sanitize/ are
// built with --sanitize=address. Each states its exit status ("// status: N",
// or "trap" for T0012) and lines its stderr must contain ("// stderr: ...");
// "// status: 0" programs must not report anything.
await section('', byFile(files(path.join(root, 'cmd/axiom/internal/tests/sanitize')), '[--sanitize=address]', async (f) => {
  const src = fs.readFileSync(f, 'utf8');
  const st = (src.match(/^\/\/ status: (\w+)/m) || [null, '0'])[1];
  const wants = [...src.matchAll(/^\/\/ stderr: (.+)$/gm)].map((m) => m[1].trim());
  const out = path.join(tmp, 'asan-' + path.basename(f, '.ax') + (native ? '' : '.wasm'));
  const b = await spawnAsync(compiler, ['build', f, '--sanitize=address', '-o', out, ...targetFlags, ...axFlags()], { encoding: 'utf8' });
  if (b.status !== 0) return `build failed: ${b.stdout}${b.stderr}`;
  const r = native ? await spawnExeAsync(out, [], { encoding: 'utf8' })
    : await spawnAsync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out], { encoding: 'utf8' });
  if (st === 'trap') {
    if (r.status === 0 || !/trap T0012 \(memory error\)/.test(r.stderr)) return `expected trap T0012, got status ${r.status}:\n${r.stderr}`;
  } else if (r.status !== Number(st)) {
    return `expected status ${st}, got ${r.status} ${r.signal || ''}:\n${r.stderr}`;
  }
  if (st === '0' && /AddressSanitizer/.test(r.stderr)) return `unexpected report:\n${r.stderr}`;
  for (const w of wants) if (!r.stderr.includes(w)) return `stderr lacks "${w}":\n${r.stderr}`;
  return null;
}), { parallel: true, timed: false });

// Instruction selection: each "// lower: <flags> | <regex> | <count>" line
// of cmd/axiom/internal/tests/lowering/*.ax builds the file with --emit=asm and those flags,
// and the regex must match exactly <count> times. x86-64 lines run only on
// x86-64 hosts (--target=native is the host). The compiler has no
// --emit=asm: the file is built with --emit=obj and checked as objdump
// disassembles it (AT&T syntax), its x86-64 lines where objdump is
// installed and its --target=aarch64 lines where aarch64-linux-gnu-objdump
// is; the others are skipped. C sources (*.c) there are checked alike.
const lowerFiles = fs.readdirSync(path.join(root, 'cmd/axiom/internal/tests/lowering'))
  .filter((f) => f.endsWith('.ax') || f.endsWith('.c')).map((f) => path.join(root, 'cmd/axiom/internal/tests/lowering', f)).sort();
await section('', byFile(lowerFiles, '[instruction selection]', async (f) => {
  let checked = 0, reason = 'no line applies to this host';
  for (const [, flags, re, count] of fs.readFileSync(f, 'utf8').matchAll(/^\/\/ lower: (.+?) \| (.+?) \| (\d+)$/gm)) {
    const fl = flags.trim().split(/\s+/);
    if (fl.includes('--target=native') && (process.arch !== 'x64' || process.env.AXIOM_NATIVE_TARGET)) continue;
    const a64 = fl.includes('--target=aarch64');
    const base = path.basename(f).replace(/\.(ax|c)$/, '');
    const out = path.join(tmp, `lower-${base}.s`);
    const c = await spawnAsync(compiler, ['build', f, '--emit=asm', '-o', out, ...fl], { encoding: 'utf8' });
    let text = null;
    if (c.status !== 0 && /--emit=asm is not supported/.test(c.stderr + c.stdout)) {
      if (!fl.includes('--target=native') && !a64) { reason = 'the compiler has no --emit=asm for this target'; continue; }
      const obj = path.join(tmp, `lower-${base}.o`);
      const o = await spawnAsync(compiler, ['build', f, '--emit=obj', '-o', obj, ...fl], { encoding: 'utf8' });
      if (o.status !== 0) return `${flags}: build failed:\n${o.stdout}${o.stderr}`;
      const d = await spawnAsync(a64 ? 'aarch64-linux-gnu-objdump' : 'objdump', ['-d', '--no-show-raw-insn', obj]);
      if (d.error || d.status !== 0) { reason = 'no objdump'; continue; }
      // (the file's own functions: the object also holds std's and the run
      // time's, named std/... and ax_..., whose instructions are not the test's)
      text = d.stdout.split(/\n(?=[0-9a-f]+ <[^>]+>:\n)/).filter((b) => !/^[0-9a-f]+ <(std\/|ax_)/.test(b)).join('\n');
    } else if (c.status !== 0) {
      return `${flags}: build failed:\n${c.stdout}${c.stderr}`;
    } else {
      text = fs.readFileSync(out, 'utf8');
    }
    checked++;
    const n = (text.match(new RegExp(re, 'g')) || []).length;
    if (n !== Number(count)) return `${flags}: /${re}/ matches ${n} times, expected ${count}`;
  }
  return checked === 0 ? { skip: true, reason } : null;
}), { parallel: true, timed: false });

// Profiling (spec §16.6).
await section('', {
  'cmd/axiom/internal/tests/profile/hot.ax [axiom profile]': () => {
    const folded = path.join(tmp, 'hot.folded');
    const c = spawnSync(compiler, ['profile', path.join(root, 'cmd/axiom/internal/tests/profile/hot.ax'), '--format=agent-json', `--folded=${folded}`,
      ...testTargets, ...extraFlags, '--', 'fast', 'loop'], { encoding: 'utf8' });
    let j = null;
    try { j = JSON.parse(c.stdout); } catch { return `bad output (status ${c.status}):\n${c.stdout}${c.stderr}`; }
    const fn = (n) => j.functions.find((f) => f.name === n);
    const site = (a, b) => j.call_sites.find((x) => x.caller === a && x.callee === b);
    if (j.schema !== 'axiom-profile/1' || j.samples < 20) return `too few samples: ${c.stdout}`;
    if (!fn('spin') || fn('spin').self_pct < 50) return `spin is not the hot function: ${JSON.stringify(j.functions)}`;
    if (!fn('main') || fn('main').total_pct < 90) return `main should be on (almost) every stack: ${JSON.stringify(j.functions)}`;
    if (!site('work', 'spin') || site('work', 'spin').line !== 21) return `missing call site work -> spin: ${JSON.stringify(j.call_sites)}`;
    if (!/^main;work;spin \d+$/m.test(fs.readFileSync(folded, 'utf8'))) return `folded stacks lack main;work;spin:\n${fs.readFileSync(folded, 'utf8')}`;
    return null;
  },
}, { timed: false });

// Separate compilation (spec §16.7): the object cache is reused and
// invalidated along imports, cached objects stay correct when the program's
// error codes are renumbered, and the cache is kept under $AXIOM_CACHE_LIMIT
// (the least recently used objects go, but nothing used or written within
// the last hour); `axiom cache size` reports the cache.
const unitsCopy = (name) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['lib.ax', 'main.ax']) fs.copyFileSync(path.join(root, 'cmd/axiom/internal/tests/units', f), path.join(dir, f));
  return dir;
};
await section('cmd/axiom/internal/tests/units', {
  '[separate compilation]': () => {
    const dir = unitsCopy('units');
    const env = { ...process.env, AXIOM_CACHE: path.join(tmp, 'units-cache') };
    const out = path.join(tmp, 'units-prog' + (native ? '' : '.wasm'));
    let want = ['42', '3', '9', 'too big', 'TooBig', '5'].join('\n');
    const lib = path.join(dir, 'lib.ax');
    const replace = (from, to) => {
      const t = fs.readFileSync(lib, 'utf8');
      if (!t.includes(from)) throw new Error(`units test: lib.ax lacks ${from}`);
      fs.writeFileSync(lib, t.replace(from, to));
    };
    // each step: an edit, the modules it should recompile (of t), the output
    const steps = [
      ['cold build', () => {}, (n, t) => n === t],
      ['no change', () => {}, (n) => n === 0],
      ['new error name renumbers all codes', () => fs.appendFileSync(path.join(dir, 'main.ax'), '\nerror { Aardvark }\n'), (n) => n === 1],
      ['library edit outside a body', () => fs.appendFileSync(lib, '\n// edited\n'), (n) => n === 2],
      // importers depend on a module's interface: the body of a function
      // that is neither generic nor inline is the module's own business
      ['library function body edit', () => replace('    calls += 1;\n', '    calls += 1;\n    _ = xs.len;\n'), (n) => n === 1],
      ['library function body edit seen in the output', () => {
        replace('return "too big";', 'return "too large";');
        want = want.replace('too big', 'too large');
      }, (n) => n === 1],
      ['generic method body edit', () => replace('        return self.b;\n', '        _ = self.a;\n        return self.b;\n'), (n) => n === 2],
      ['library signature edit', () => fs.appendFileSync(lib, '\npub fn more() u32 {\n    return 1;\n}\n'), (n) => n === 2],
      // on wasm the thread-locals of the whole program share one block whose
      // layout every module's code uses, so a new one recompiles everything
      ['new thread-local', () => fs.appendFileSync(lib, '\nthreadlocal let mut more2: u8 = 0;\n'),
        (n, t) => native ? n === 2 : n === t],
    ];
    for (const [what, edit, ok] of steps) {
      edit();
      const c = spawnSync(compiler, ['build', path.join(dir, 'main.ax'), '-o', out, '--verbose', '--units=module', ...targetFlags], { encoding: 'utf8', env });
      const m = /(\d+) modules, (\d+) compiled/.exec(c.stderr);
      if (c.status !== 0 || !m) return `${what}: build failed:\n${c.stdout}${c.stderr}`;
      if (!ok(Number(m[2]), Number(m[1]))) return `${what}: ${m[0]}`;
      const r = hostRun(out);
      if (r.stdout.trim() !== want) return `${what}: output\n${r.stdout}${r.stderr}`;
    }
    return null;
  },
  '[cache eviction]': () => {
    const dir = unitsCopy('evict');
    const cache = path.join(tmp, 'evict-cache');
    const env = { ...process.env, AXIOM_CACHE: cache, AXIOM_CACHE_LIMIT: '1' };
    const out = path.join(tmp, 'evict-prog' + (native ? '' : '.wasm'));
    const build = () => spawnSync(compiler, ['build', path.join(dir, 'main.ax'), '-o', out, '--verbose', '--units=module', ...targetFlags], { encoding: 'utf8', env });
    const objs = () => fs.readdirSync(path.join(cache, 'obj')).sort();
    const c1 = build();
    const m = /(\d+) modules, (\d+) compiled/.exec(c1.stderr);
    if (c1.status !== 0 || !m) return `cold build failed:\n${c1.stdout}${c1.stderr}`;
    if (/evicted/.test(c1.stderr)) return `fresh objects evicted: ${c1.stderr}`;
    const fresh = objs();
    // stale files (objects of old builds, a temporary of an interrupted one)
    // are over the limit and go; the objects this build uses stay
    const old = (Date.now() - 3 * 3600 * 1000) / 1000;
    for (const f of ['stale1.o', 'stale2.o', 'x.o.tmp999']) {
      const p = path.join(cache, 'obj', f);
      fs.writeFileSync(p, Buffer.alloc(4096));
      fs.utimesSync(p, old, old);
    }
    const size = spawnSync(compiler, ['cache', 'size'], { encoding: 'utf8', env });
    if (!new RegExp(`^${cache.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/obj: ${fresh.length + 3} objects, .* \\(limit 1 B\\)\n$`).test(size.stdout))
      return `cache size: ${size.stdout}${size.stderr}`;
    const c2 = build();
    if (c2.status !== 0) return `second build failed:\n${c2.stdout}${c2.stderr}`;
    if (!/(\d+) modules, 0 compiled/.test(c2.stderr)) return `second build recompiled: ${c2.stderr}`;
    if (!/evicted 3 cached objects \(12\.0 KiB\)/.test(c2.stderr)) return `eviction not reported: ${c2.stderr}`;
    return objs().join() !== fresh.join() ? `objects after eviction: ${objs().join(' ')}` : null;
  },
}, { timed: false });

// The node host's directory handles (ax_dir_*) pin the directory they
// opened: a symbolic link swapped in for it afterwards is not followed,
// so fs.remove_all and fs.walk cannot be led out of their tree.
await section('std/internal/runtime/host.mjs', {
  'directory handles do not follow a swapped-in link': () => {
    const dir = path.join(tmp, 'dirswap');
    fs.mkdirSync(path.join(dir, 'a/sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a/sub/f'), 'x');
    fs.mkdirSync(path.join(dir, 'victim'));
    fs.writeFileSync(path.join(dir, 'victim/keep'), 'x');
    const script = `
      import fs from 'node:fs';
      import { createHost } from ${JSON.stringify(path.join(root, 'std/internal/runtime/host.mjs'))};
      const dir = ${JSON.stringify(dir)};
      const memory = new WebAssembly.Memory({ initial: 1 });
      const ax = createHost({ memory }).axiom;
      const put = (s) => { const b = Buffer.from(s); new Uint8Array(memory.buffer, 0, b.length).set(b); return [0, b.length]; };
      const da = ax.ax_dir_open(-1, ...put(dir + '/a'));
      const ds = ax.ax_dir_open(da, ...put('sub'));
      fs.renameSync(dir + '/a/sub', dir + '/a/sub.old');
      fs.symlinkSync(dir + '/victim', dir + '/a/sub');
      const n = ax.ax_dir_read(ds, 1000, 100);
      const listing = n > 0 ? Buffer.from(new Uint8Array(memory.buffer, 1000, n)).toString('latin1') : String(n);
      const removed = ax.ax_dir_remove(ds, ...put('keep'), 0);
      const opened = ax.ax_dir_open(da, ...put('sub'));
      console.log(JSON.stringify({ da, ds, listing, removed, opened }));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    let o;
    try { o = JSON.parse(r.stdout); } catch (e) { return `${e.message}\n${r.stdout}${r.stderr}`; }
    if (o.da < 0 || o.ds < 0) return `could not open: ${r.stdout}`;
    // through the pinned descriptor (Linux) the handle still lists the old
    // directory; elsewhere it notices the swap (ELOOP, -40)
    if (o.listing !== '\u0001f\u0000' && o.listing !== '-40') return `listing after the swap: ${JSON.stringify(o.listing)}`;
    if (o.removed !== -2 && o.removed !== -40) return `remove through the handle: ${o.removed}`;
    if (o.opened !== -40) return `opening the link: ${o.opened}`;
    return fs.existsSync(path.join(dir, 'victim/keep')) ? null : 'victim/keep was removed';
  },
  // ax_tz_local (std/README.md): the zone that the host builds from what the
  // JavaScript engine knows of $TZ is the database's, for zones whose
  // daylight saving flags the engine's offsets show (tests/host/tz_host.ax)
  'the local zone without a database (ax_tz_local)': async () => {
    const out = path.join(tmp, 'tz_host.wasm');
    const c = spawnSync(compiler, ['build', path.join(root, 'cmd/axiom/internal/tests/host/tz_host.ax'), '--target=wasm32', '-o', out], { encoding: 'utf8' });
    if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
    for (const z of ['America/New_York', 'Europe/Paris', 'Asia/Kolkata', 'Australia/Lord_Howe', 'America/Sao_Paulo', 'Pacific/Chatham', 'Asia/Tehran', 'UTC']) {
      const r = spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), out, '--', z],
        { encoding: 'utf8', env: { ...process.env, TZ: z } });
      if (r.status === 3) return { skip: true, reason: 'no time zone database' };
      if (r.status === 0 && r.stdout.trim() !== '0') {
        // (the engine has a database of its own, whose past can be another
        // version's: +VERSION is macOS's)
        const read = (n) => { try { return fs.readFileSync(`/usr/share/zoneinfo/${n}`, 'latin1').slice(0, 100); } catch { return ''; } };
        const sys = (/^\s*(\d{4}[a-z]+)\s*$/.exec(read('+VERSION')) || /^# version (\d{4}[a-z]+)/.exec(read('tzdata.zi')) || [])[1];
        if (sys && process.versions.tz && sys !== process.versions.tz) {
          return { skip: true, reason: `${z}: node's time zones are ${process.versions.tz}'s, the system's ${sys}'s` };
        }
      }
      if (r.status !== 0 || r.stdout.trim() !== '0') return `${z}: status ${r.status}, mismatches: ${r.stdout}${r.stderr}`;
    }
    return null;
  },
}, { timed: false });

// axiom test --show-output (spec §17.2): a passing test's output is shown
// only when asked for.
await section('axiom test', {
  '--show-output': () => {
    const dir = path.join(tmp, 'showout');
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(dir, 't.ax');
    fs.writeFileSync(src, [
      'import "std/io" as io;', '',
      'test "prints" {',
      '    io.stdout().write_all("hello from the test\\n")!;',
      '}', ''].join('\n'));
    const quiet = spawnSync(compiler, ['test', src, ...targetFlags], { encoding: 'utf8' });
    const shown = spawnSync(compiler, ['test', src, '--show-output', ...targetFlags], { encoding: 'utf8' });
    if (quiet.status !== 0 || shown.status !== 0) return `tests failed:\n${quiet.stdout}${quiet.stderr}${shown.stdout}${shown.stderr}`;
    if (/output:/.test(quiet.stdout)) return `output shown without the flag:\n${quiet.stdout}`;
    return /ok   prints \(\d+ ms\)\n     output:\n       \| hello from the test\n/.test(shown.stdout) ? null : `output not shown:\n${shown.stdout}`;
  },
  // (the address sanitizer is axiom test's default, spec §16.8; --sanitize=none
  // turns it off; on wasm64 too)
  '--sanitize: address by default, none when asked': () => {
    const dir = path.join(tmp, 'testsan');
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(dir, 't.ax');
    fs.writeFileSync(src, ['test "the sanitizer is on" {', '    @expect(@sanitize_address());', '}', ''].join('\n'));
    const on = spawnSync(compiler, ['test', src, ...targetFlags], { encoding: 'utf8' });
    if (on.status !== 0) return `by default:\n${on.stdout}${on.stderr}`;
    const off = spawnSync(compiler, ['test', src, '--sanitize=none', '--format=agent-json', ...targetFlags], { encoding: 'utf8' });
    const t = off.status === 1 ? JSON.parse(off.stdout).tests[0] : null;
    if (!t || t.failure.code !== 'T0011') return `--sanitize=none:\n${off.stdout}${off.stderr}`;
    if (native) return null;
    const w64 = spawnSync(compiler, ['test', src, '--target=wasm64'], { encoding: 'utf8' });
    return w64.status === 0 ? null : `wasm64:\n${w64.stdout}${w64.stderr}`;
  },
  // (testing/lifetime.ax, which fails with T0012 under axiom test, without its
  // `unsafe`: an error at both of its uses after free, and with
  // --allow-unmarked a warning, which --no-warn=W0711 turns off)
  'E0711 without unsafe, or W0711': () => {
    const f = path.join(tmp, 'lifetime.ax');
    const src = fs.readFileSync(path.join(root, 'cmd/axiom/internal/tests/testing/lifetime.ax'), 'utf8');
    fs.writeFileSync(f, src.replace('unsafe(s[0] + buf[0])', 's[0] + buf[0]'));
    const line = src.split('\n').findIndex((l) => l.includes('s[0] + buf[0]')) + 1;
    const diags = (flags) => {
      const r = spawnSync(compiler, ['check', f, '--format=agent-json', ...flags], { encoding: 'utf8' });
      return JSON.parse(r.stdout).diagnostics.map((x) => `${x.code}:${x.span.start_line}:${x.span.start_col}`).join(' ');
    };
    for (const [flags, code] of [[[], 'E0711'], [['--allow-unmarked'], 'W0711'], [['--allow-unmarked', '--no-warn=W0711'], null]]) {
      const got = diags(flags), want = code ? `${code}:${line}:13 ${code}:${line}:20` : '';
      if (got !== want) return `with ${flags.join(' ') || 'no flags'}: ${got || 'nothing'}`;
    }
    return null;
  },
  // (testing/audit/unsafe_marks.ax: what needs `unsafe` (spec §12.9), in it and
  // outside it; its comments say which lines are which)
  'E0712 and W0712 report what needs unsafe, and the fixes satisfy it': () => {
    const src = fs.readFileSync(path.join(root, 'cmd/axiom/internal/tests/testing/audit/unsafe_marks.ax'), 'utf8');
    const f = path.join(tmp, 'unsafe_marks.ax');
    fs.writeFileSync(f, src);
    const check = (flags) => {
      const r = spawnSync(compiler, ['check', f, '--format=agent-json', '--no-warn=W0714', ...flags], { encoding: 'utf8' });
      return JSON.parse(r.stdout).diagnostics;
    };
    const allowed = check(['--allow-unmarked']);
    if (allowed.length) return `with --allow-unmarked: ${allowed.map((d) => d.code).join(' ')}`;
    const want = src.split('\n').flatMap((l, i) => (l.includes('// W0712') ? [`W0712:${i + 1}`] : [])).join(' ');
    const lines = (ds) => ds.map((d) => `${d.code}:${d.span.start_line}`).join(' ');
    const warned = lines(check(['--allow-unmarked', '--warn=W0712']));
    if (warned !== want) return `expected ${want}\ngot      ${warned}`;
    const diags = check([]);
    if (lines(diags) !== want.replaceAll('W0712', 'E0712')) return `by default: ${lines(diags)}`;
    const edits = diags.flatMap((d) => d.fixes[0].edits).sort((a, b) => b.start_byte - a.start_byte);
    let b = Buffer.from(src);
    for (const e of edits) b = Buffer.concat([b.subarray(0, e.start_byte), Buffer.from(e.replacement), b.subarray(e.end_byte)]);
    fs.writeFileSync(f, b);
    const after = check([]);
    return after.length ? `after the fixes: ${after.map((d) => `${d.code}:${d.span.start_line}`).join(' ')}` : null;
  },
  'std, lib and the compiler mark what needs unsafe': () => {
    const unmarked = (file, target) => {
      const r = spawnSync(compiler, ['audit', file, '--all', '--format=agent-json', `--target=${target}`, `--std=${path.join(root, 'std')}`],
        { encoding: 'utf8', cwd: root, maxBuffer: 1 << 28 });
      if (r.status !== 0) return [];  // (a part file, or a module for other targets)
      return JSON.parse(r.stdout).packages
        .flatMap((p) => p.sites.filter((s) => !s.unsafe).map((s) => s.file));
    };
    const targets = ['x86_64', 'aarch64-macos', 'x86_64-windows', 'wasm32'];
    const walk = (d) => fs.readdirSync(path.join(root, d), { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : e.name.endsWith('.ax') ? [`${d}/${e.name}`] : []));
    const bad = new Set(targets.flatMap((t) => unmarked('cmd/axiom/src/main.ax', t)));
    for (const f of [...walk('std'), ...walk('lib')]) {
      if (!/@ptr_|@slice_from_ptr|@bit_cast|@cast_slice|@memory_discard|extern "C"|import part/.test(fs.readFileSync(path.join(root, f), 'utf8'))) continue;
      for (const t of targets) for (const s of unmarked(f, t)) bad.add(s);
    }
    return bad.size ? `operations outside unsafe in: ${[...bad].join(' ')}` : null;
  },
  'axiom audit': () => {
    const f = 'cmd/axiom/internal/tests/testing/audit/unsafe_marks.ax';
    const audit = (flags, file = f) => spawnSync(compiler, ['audit', file, ...flags, `--std=${path.join(root, 'std')}`], { encoding: 'utf8', cwd: root });
    const lines = fs.readFileSync(path.join(root, f), 'utf8').split('\n');
    const at = (mark) => lines.flatMap((l, i) => (l.includes(mark) ? [i + 1] : [])).join(' ');
    const r = audit(['--format=agent-json']);
    if (r.status !== 0) return `status ${r.status}: ${r.stdout}${r.stderr}`;
    const j = JSON.parse(r.stdout);
    if (j.schema !== 'axiom-audit/1' || j.c_sources !== 0) return r.stdout;
    const mine = j.packages.find((p) => p.name === '(program)');
    const std = j.packages.find((p) => p.name === 'std');
    if (!mine || !std || std.sites !== null || std.marked + std.unmarked === 0) return `packages: ${r.stdout}`;
    const where = (u) => mine.sites.filter((s) => s.unsafe === u).map((s) => s.line).join(' ');
    if (where(false) !== at('// W0712')) return `unmarked: ${where(false)}, expected ${at('// W0712')}`;
    if (where(true) !== at('// marked')) return `marked: ${where(true)}, expected ${at('// marked')}`;
    if (mine.unsafe_functions !== 1) return `${mine.unsafe_functions} unsafe functions`;
    const kinds = [...new Set(mine.sites.map((s) => s.kind))].sort().join(' ');
    if (kinds !== 'builtin extern move thread uninit unsafe-fn') return `kinds: ${kinds}`;
    const all = JSON.parse(audit(['--format=agent-json', '--all']).stdout).packages.find((p) => p.name === 'std');
    if (all.sites.length !== all.marked + all.unmarked) return `--all lists ${all.sites.length} of std's`;
    const h = audit([]);
    if (!h.stdout.includes(`${f}:${at('// marked').split(' ')[0]}:`) || !/\(unmarked\)/.test(h.stdout)) return `human:\n${h.stdout}`;
    // (a package, from the directory it is in: its default output's name is its own)
    const pkgs = path.join(tmp, 'audit-pkg');
    fs.mkdirSync(path.join(pkgs, 'pk/src'), { recursive: true });
    fs.writeFileSync(path.join(pkgs, 'pk/axiom.toml'), '[package]\nname = "pk"\nversion = "0.1.0"\n');
    fs.writeFileSync(path.join(pkgs, 'pk/src/main.ax'), 'export fn main() i32 {\n    let p = unsafe(@ptr_from_int(*i32, 8));\n    return @int_cast(i32, @int_from_ptr(p)) - 8;\n}\n');
    for (const cmd of ['check', 'audit']) {
      const p = spawnSync(compiler, [cmd, 'pk'], { encoding: 'utf8', cwd: pkgs });
      if (p.status !== 0) return `axiom ${cmd} of a package: ${p.stdout}${p.stderr}`;
      if (cmd === 'audit' && !/^pk: 1 operation in 'unsafe', 0 outside it/m.test(p.stdout)) return p.stdout;
    }
    const bad = audit([], 'cmd/axiom/internal/tests/errors/unsafe_fn_unmarked.ax');
    return bad.status === 1 && /E0712/.test(bad.stderr + bad.stdout) ? null : `of a wrong program: ${bad.status}`;
  },
}, { timed: false });

// The tour (docs/tour.md): each program in docs/tour/ appears verbatim in
// the page, builds for the suite's target, and prints its .out file;
// tests.ax's tests pass.
{
  const tourDir = path.join(root, 'docs/tour');
  const page = () => fs.readFileSync(path.join(root, 'docs/tour.md'), 'utf8');
  await section('', byFile(files(tourDir), '', (f) => {
    const base = path.basename(f, '.ax');
    const src = fs.readFileSync(f, 'utf8');
    if (!page().includes('```axiom\n' + src.trimEnd() + '\n```')) return 'the program is not in docs/tour.md as written';
    const dir = path.join(tmp, 'tour-' + base);
    fs.mkdirSync(dir, { recursive: true });
    const outFile = path.join(tourDir, base + '.out');
    if (!fs.existsSync(outFile)) {
      const c = spawnSync(compiler, ['test', f, ...targetFlags], { encoding: 'utf8' });
      return c.status !== 0 || !/\n3 passed, 0 failed/.test(c.stdout) ? `tests:\n${c.stdout}${c.stderr}` : null;
    }
    const out = path.join(dir, base + (native ? '' : '.wasm'));
    const c = spawnSync(compiler, ['build', f, '-o', out, ...targetFlags], { encoding: 'utf8' });
    if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
    const r = hostRun(out);
    const want = fs.readFileSync(outFile, 'utf8');
    if (r.status !== 0) return `exit ${r.status}:\n${r.stdout}${r.stderr}`;
    return r.stdout !== want ? `output:\n${r.stdout}--- expected:\n${want}` : null;
  }), { timed: false });
}

// Diagnostic codes (spec §16.3): the table lists exactly the codes the
// compiler emits, and every emitted code is asserted by some test. A code
// that no test can reach is listed here with the reason.
await section('spec §16.3', {
  'diagnostic codes: the compiler, the spec and the tests agree': () => {
    const codesIn = (text) => new Set([...text.matchAll(/"([EW]\d{4})"/g)].map((m) => m[1]));
    const readAll = (dir, ext) => fs.readdirSync(dir).filter((f) => f.endsWith(ext)).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    const emittedAx = codesIn(readAll(path.join(root, 'cmd/axiom/src'), '.ax'));
    const spec = fs.readFileSync(path.join(root, 'docs/spec.md'), 'utf8');
    const tableText = spec.slice(spec.indexOf('### 16.3 Diagnostic codes'), spec.indexOf('### 16.4 '));
    const table = new Set([...tableText.matchAll(/^\| ([EW]\d{4}) \|/gm)].map((m) => m[1]));
    // codes a test asserts: expect-error directives, and codes named in the suite's own checks
    const asserted = new Set();
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ax|mjs|toml)$/.test(e.name)) for (const m of fs.readFileSync(p, 'utf8').matchAll(/\b[EW]\d{4}\b/g)) asserted.add(m[0]);
      }
    };
    walk(path.join(root, 'cmd/axiom/internal/tests'));
    const unreachable = {
      E0651: 'needs 65535 error names',
      E9003: 'a tool the command needs is missing (node, cc)',
      E9004: 'the system linker failed',
      E9006: 'the test runner itself failed',
      E9007: 'an internal failure of code generation or formatting',
    };
    const problems = [];
    const diff = (a, b) => [...a].filter((x) => !b.has(x)).sort();
    const notInTable = diff(emittedAx, table), notEmitted = diff(table, emittedAx);
    if (notInTable.length) problems.push(`emitted but not in the spec's table: ${notInTable.join(' ')}`);
    if (notEmitted.length) problems.push(`in the spec's table but not emitted: ${notEmitted.join(' ')}`);
    const untested = diff(emittedAx, asserted).filter((c) => !(c in unreachable));
    if (untested.length) problems.push(`emitted but asserted by no test: ${untested.join(' ')}`);
    return problems.length ? `\n  ${problems.join('\n  ')}` : null;
  },
}, { timed: false });

// One iterator protocol (spec §15.3): every public method named `next` in std
// is `next(self: *mut Self) ?T` or `next(self: *mut Self) E!?T` (the end is
// `.none`, never an error, a sentinel or a bool). A cursor read through its
// fields names its step `advance`. A free function named `next` is not a method.
await section('spec §15.3', {
  'every public method named next in std and lib is an iterator\'s': () => {
    const exempt = new Set([]);  // 'path/to/module.ax: Type', each with the reason why
    const problems = [];
    for (const [f, src] of stdSrc) {
      const rel = path.relative(root, f);
      const lines = src.split('\n');
      let owner = '';
      lines.forEach((line, i) => {
        const o = line.match(/^(?:pub )?(?:nocopy )?(?:struct|union|enum) (\w+)/);
        if (o) owner = o[1];
        const m = line.match(/^\s+pub fn next(\[[^\]]*\])?\((.*)$/);
        if (!m || !/^\s/.test(line)) return;
        let sig = m[2];
        for (let k = i + 1; !sig.includes('{') && k < lines.length; k++) sig += ' ' + lines[k].trim();
        sig = sig.slice(0, sig.lastIndexOf('{')).trim();
        const p = sig.match(/^self: \*mut (\w+)(?:\.\[[^\]]*\])?\) (.*)$/);
        const ok = p && !m[1] && (p[1] === 'Self' || p[1] === owner) && /^(?:(?:[\w.]+|\{[^}]*\})?!)?\?\S/.test(p[2]);
        if (!ok && !exempt.has(`${rel}: ${owner}`)) problems.push(`${rel}:${i + 1}: ${owner}.next(${sig}`);
      });
    }
    return problems.length ? `\n  ${problems.join('\n  ')}` : null;
  },
}, { timed: false });

// The core (std/, workstream G2 of docs/agent-fit-plan.md; spec §4.1): it
// imports only itself, the compiler imports only it, and every public item
// of the modules `axiom doc std` lists has a `///` comment (W0320). Its tests
// run with --overflow=trap ([axiom test], above).
{
  const impRe = /^\s*import\s+(?:part\s+)?"([^"]+)"/gm;
  const target = (from, ip) => {
    if (ip.startsWith('pkg:')) return null;
    const p = /\.ax$/.test(ip) ? ip : `${ip}.ax`;
    if (ip.startsWith('std/') || ip.startsWith('lib/')) return path.join(root, p);
    return path.resolve(path.dirname(from), p);
  };
  const under = (p, dir) => p.startsWith(path.join(root, dir) + path.sep);
  // the C front end's arithmetic, which the compiler folds C constants with
  // and C programs link (docs/c.md): lib/c/rt, since a release finds the C
  // runtime there, and imported by a relative path, which the seed resolves;
  // these import nothing but each other
  const compilerLib = new Set(['lib/c/rt/ldouble.ax', 'lib/c/rt/wideint.ax', 'lib/c/rt/decimal.ax', 'lib/c/rt/dec_env.ax']
    .map((f) => path.join(root, f)));
  await section('core', {
    'the core imports only the core': () => {
      const bad = [];
      for (const f of coreFiles) {
        for (const m of fs.readFileSync(f, 'utf8').matchAll(impRe)) {
          const t = target(f, m[1]);
          if (t && !under(t, 'std')) bad.push(`${path.relative(root, f)}: ${m[1]}`);
        }
      }
      return bad.length ? `\n  ${bad.join('\n  ')}` : null;
    },
    'the compiler imports only the core': () => {
      const bad = [], seen = new Set();
      const stack = fs.readdirSync(path.join(root, 'cmd/axiom/src'), { recursive: true })
        .filter((n) => n.endsWith('.ax')).map((n) => path.join(root, 'cmd/axiom/src', n));
      while (stack.length) {
        const f = stack.pop();
        if (seen.has(f)) continue;
        seen.add(f);
        for (const m of fs.readFileSync(f, 'utf8').matchAll(impRe)) {
          const t = target(f, m[1]);
          if (!t) continue;
          const ok = under(t, 'cmd/axiom/src') || under(t, 'std') || (compilerLib.has(t) && (under(f, 'cmd/axiom/src') || compilerLib.has(f)));
          if (!ok) bad.push(`${path.relative(root, f)}: ${m[1]}`);
          if (fs.existsSync(t)) stack.push(t);
        }
      }
      return bad.length ? `\n  ${bad.join('\n  ')}` : null;
    },
    'of the libraries, only the C runtime imports std/internal': () => {
      const bad = [];
      for (const f of libFiles) {
        if (under(f, 'lib/c/rt')) continue;
        for (const m of fs.readFileSync(f, 'utf8').matchAll(impRe)) {
          const t = target(f, m[1]);
          if (t && under(t, 'std/internal')) bad.push(`${path.relative(root, f)}: ${m[1]}`);
        }
      }
      return bad.length ? `\n  ${bad.join('\n  ')}` : null;
    },
    'every public item of the core is documented (W0320)': async () => {
      const stdDir = path.join(root, 'std');
      const l = spawnSync(compiler, ['doc', 'std', '--format=agent-json', `--std=${stdDir}`], { encoding: 'utf8', cwd: root });
      let mods;
      try { mods = JSON.parse(l.stdout).modules; } catch { return `axiom doc std: ${l.stdout}${l.stderr}`; }
      const got = [];
      for (const m of mods) {
        const c = await spawnAsync(compiler, ['check', m.file, '--warn=W0320', '--format=agent-json', `--std=${stdDir}`],
          { encoding: 'utf8', cwd: root, timeout: compileTimeout });
        let j;
        try { j = JSON.parse(c.stdout); } catch { return `axiom check ${m.file}: ${c.stdout}${c.stderr}`; }
        if (j.status === 'error') return `axiom check ${m.file}: ${c.stdout}`;
        for (const d of j.diagnostics) if (d.code === 'W0320') got.push(`${d.file}:${d.span.start_line}: ${d.message}`);
      }
      if (mods.length < 40) return `axiom doc std listed only ${mods.length} modules`;
      return got.length ? `\n  ${got.join('\n  ')}` : null;
    },
  }, { timed: false });
}

// Flags with no other assertion: each builds a program that then runs, or
// produces the text asked for; `axiom version`; the version module's tests.
{
  const dir = path.join(tmp, 'flags');
  const src = path.join(dir, 'p.ax');
  const prepare = () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(src, 'import "std/io" as io;\n\nexport fn main() i32 {\n    io.stdout().write_all("flag ok\\n") catch return 1;\n    return 0;\n}\n');
  };
  const runs = (out) => {
    const r = hostRun(out);
    return r.status === 0 && r.stdout === 'flag ok\n' ? null : `ran wrong: ${r.status}\n${r.stdout}${r.stderr}`;
  };
  const builds = (flag, n) => () => {
    prepare();
    const o = path.join(dir, n + (native ? '' : '.wasm'));
    const c = spawnSync(compiler, ['build', src, flag, '-o', o, ...targetFlags], { encoding: 'utf8' });
    return c.status ? c.stderr : runs(o);
  };
  await section('flags', {
    '--stack-traces=off': builds('--stack-traces=off', 'st'),
    '--overflow=wrap': builds('--overflow=wrap', 'ow'),
    '--units=program': builds('--units=program', 'up'),
    '--overflow=saturate is refused, naming the @*_sat builtins': () => {
      prepare();
      const c = spawnSync(compiler, ['build', src, '--overflow=saturate', '-o', path.join(dir, 'os'), ...targetFlags], { encoding: 'utf8' });
      return c.status !== 0 && /E9001/.test(c.stderr) && /@add_sat/.test(c.stderr) ? null : `status ${c.status}: ${c.stderr}`;
    },
    '--overflow=report: each site once, on stderr or in AXIOM_OVERFLOW_LOG, and the wrapped values': () => {
      prepare();
      const f = path.join(dir, 'ovr.ax');
      fs.writeFileSync(f, [
        'import "std/io" as io;', '',
        'fn add(a: u8, b: u8) u8 {', '    return a + b;', '}', '',
        'fn show(x: i64) void {', '    let mut buf: [24]u8 = [0; 24];',
        '    io.stdout().println(io.fmt_i64(buf[..], x)) catch return;', '}', '',
        'export fn main() i32 {',
        '    let mut x: u8 = 0;', '    for _i in 0..@as(u32, 10) {', '        x = add(x, 200);', '    }',
        '    show(@as(i64, x));',
        '    let mut k: i32 = -2147483647;', '    k -= 1;',
        '    for _j in 0..@as(u32, 3) {', '        k = -k;', '        k = k / -1;', '        k = @abs(k);', '        k = k * 3;', '    }',
        '    show(@as(i64, k));',
        '    let w: u32 = 7;', '    show(@as(i64, w -% 8));', '    show(@as(i64, w - 1));',
        '    return 0;', '}', ''].join('\n'));
      const want = ['ovr.ax:4:12: integer overflow (T0002), wrapped: a + b', 'ovr.ax:21:13: integer overflow (T0002), wrapped: -k',
        'ovr.ax:22:13: integer overflow (T0002), wrapped: k / -1', 'ovr.ax:23:13: integer overflow (T0002), wrapped: @abs(k)',
        'ovr.ax:24:13: integer overflow (T0002), wrapped: k * 3'].join('\n') + '\n';
      const wantOut = '208\n-2147483648\n4294967295\n6\n';
      for (const o of ['-O0', '-O2']) {
        const exe = path.join(dir, `ovr${o}` + (native ? '' : '.wasm'));
        const c = spawnSync(compiler, ['build', 'ovr.ax', '--overflow=report', o, '-o', exe, ...targetFlags], { encoding: 'utf8', cwd: dir });
        if (c.status) return c.stderr;
        const log = path.join(dir, `ovr${o}.log`);
        for (const logged of [false, true]) {
          const env = { ...process.env };
          if (logged) env.AXIOM_OVERFLOW_LOG = log;
          else delete env.AXIOM_OVERFLOW_LOG;
          const r = native ? spawnExe(exe, [], { encoding: 'utf8', env })
            : spawnSync(process.execPath, [path.join(root, 'std/internal/runtime/host.mjs'), exe], { encoding: 'utf8', env });
          const err = logged ? fs.readFileSync(log, 'utf8') : r.stderr.replace(/\r/g, '');
          if (r.status !== 0 || r.stdout.replace(/\r/g, '') !== wantOut || err !== want || (logged && r.stderr)) {
            return `${o}${logged ? ', AXIOM_OVERFLOW_LOG' : ''}: status ${r.status}\n${r.stdout}--- reported\n${err}--- stderr\n${logged ? r.stderr : ''}`;
          }
        }
      }
      return null;
    },
    '-g': builds('-g', 'g'),
    '--emit=obj': () => {
      if (!native) return { skip: true, reason: 'native only' };
      prepare();
      const o = path.join(dir, 'p.o');
      const c = spawnSync(compiler, ['build', src, '--emit=obj', '-o', o, nativeTarget], { encoding: 'utf8' });
      if (c.status) return c.stderr;
      return fs.statSync(o).size > 100 ? null : 'an empty object file';
    },
    'an --emit=obj object links into a C program (examples/c_interop)': () => {
      if (!native || process.platform !== 'linux') return { skip: true, reason: 'native, on Linux only' };
      // (the host's cc links for the host)
      if (process.env.AXIOM_NATIVE_TARGET) return { skip: true, reason: 'not when cross testing' };
      if (spawnSync('cc', ['--version']).status !== 0) return { skip: true, reason: 'no C compiler' };
      prepare();
      const ex = path.join(root, 'examples/c_interop');
      const o = path.join(dir, 'stats.o');
      const h = path.join(dir, 'stats.h');
      const c = spawnSync(compiler, ['build', path.join(ex, 'stats.ax'), '--emit=obj', `--emit-header=${h}`, '-o', o,
        nativeTarget], { encoding: 'utf8' });
      if (c.status) return c.stderr;
      const exe = path.join(dir, 'c_interop');
      const l = spawnSync('cc', [`-I${dir}`, path.join(ex, 'main.c'), o, '-o', exe], { encoding: 'utf8' });
      if (l.status) return `cc: ${l.stdout}${l.stderr}`;
      const r = spawnSync(exe, [], { encoding: 'utf8' });
      return r.status === 0 && /sorted 5 values/.test(r.stdout) ? null : `status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    'compiled in parts (AXIOM_PARTS=3): runs, its trace names its functions, the same bytes each time': () => {
      if (!native) return { skip: true, reason: 'native only' };
      prepare();
      const f = path.join(dir, 'parts.ax');
      fs.writeFileSync(f, [
        'import "std/io" as io;', '',
        'let mut start: i32 = 3;', '',
        'fn deep(n: i32) i32 {', '    if n > 3 {', '        @trap();', '    }', '    return n;', '}', '',
        'fn mid(n: i32) i32 {', '    return deep(n + 1) * 2;', '}', '',
        'export fn main() i32 {',
        '    io.stdout().write_all("parts ok\\n") catch return 1;',
        '    return mid(start);', '}', ''].join('\n'));
      const env = { ...process.env, AXIOM_PARTS: '3' };
      const outs = [];
      // (to one path: a Windows executable names its PDB by its path, and
      // its PDB's GUID is a hash of the image)
      const o = path.join(dir, 'parts1');
      for (let k = 0; k < 2; k++) {
        const c = spawnSync(compiler, ['build', f, '-O2', '-o', o, nativeTarget], { encoding: 'utf8', env });
        if (c.status) return c.stderr;
        outs.push(fs.readFileSync(o));
      }
      if (!outs[0].equals(outs[1])) return 'two builds differ';
      const r = hostRun(o);
      return r.status !== 0 && /parts ok/.test(r.stdout) && /at deep/.test(r.stderr) && /at main/.test(r.stderr)
        ? null : `status ${r.status}:\n${r.stdout}${r.stderr}`;
    },
    'C asm naming static functions and data, compiled in parts (AXIOM_PARTS=3)': () => {
      if (!native) return { skip: true, reason: 'native only' };
      if (/macos/.test(process.env.AXIOM_NATIVE_TARGET || '') || (!process.env.AXIOM_NATIVE_TARGET && process.platform === 'darwin')) {
        return { skip: true, reason: 'not Mach-O (symbol names)' };
      }
      prepare();
      // asm naming statics (the parts' objects name them uniquely: each
      // part's asm finds them), and asm defining a local symbol that other
      // asm names (which keeps the program in one unit)
      const prog = (labels) => [
        '#include <stdio.h>',
        'static int counter = 5;',
        'static int twice(int x) { return 2 * x; }',
        'static int calls;',
        'static void helper(void) { calls++; }',
        'void tmpl_fn(void);',
        'static int use_static(void) {',
        '    int r;',
        '#if defined(__AXIOM_ASM_X86_64__) && __AXIOM_BITFIELD_LAYOUT__ == 2',
        '    __asm__ volatile("movl counter(%%rip), %%ecx\\n\\tsub $40, %%rsp\\n\\tcall twice\\n\\tadd $40, %%rsp\\n\\tmovl %%eax, %0"',
        '                     : "=r"(r) : : "rax", "rcx", "rdx", "r8", "r9", "r10", "r11", "memory");',
        '#elif defined(__AXIOM_ASM_X86_64__)',
        '    __asm__ volatile("movl counter(%%rip), %%edi\\n\\tcall twice\\n\\tmovl %%eax, %0"',
        '                     : "=r"(r) : : "rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11", "memory");',
        '#else',
        '    __asm__ volatile("adrp x9, counter\\n\\tldr w0, [x9, :lo12:counter]\\n\\tbl twice\\n\\tmov %w0, w0"',
        '                     : "=r"(r) : : "x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x9", "x10", "x11", "x12",',
        '                       "x13", "x14", "x15", "x16", "x17", "x30", "memory");',
        '#endif',
        '    return r;',
        '}',
        '#if defined(__AXIOM_ASM_X86_64__) && __AXIOM_BITFIELD_LAYOUT__ == 2',
        '__asm__(".text\\n.globl tmpl_fn\\ntmpl_fn:\\n  sub $40, %rsp\\n  call helper\\n  add $40, %rsp\\n  ret\\n");',
        '#elif defined(__AXIOM_ASM_X86_64__)',
        '__asm__(".text\\n.globl tmpl_fn\\ntmpl_fn:\\n  push %rax\\n  call helper\\n  pop %rax\\n  ret\\n");',
        '#else',
        '__asm__(".text\\n.p2align 2\\n.globl tmpl_fn\\ntmpl_fn:\\n  stp x29, x30, [sp, #-16]!\\n  bl helper\\n  ldp x29, x30, [sp], #16\\n  ret\\n");',
        '#endif',
        ...(labels ? [
          'static void def(void) { __asm__ volatile(".pushsection .rodata.parts_tab, \\"a\\"\\n.p2align 3\\nparts_tab: .quad 42\\n.popsection"); }',
          'static unsigned long long use(void) {',
          '    const unsigned long long *p;',
          '#ifdef __AXIOM_ASM_X86_64__',
          '    __asm__("lea parts_tab(%%rip), %0" : "=r"(p));',
          '#else',
          '    __asm__("adrp %0, parts_tab\\n\\tadd %0, %0, :lo12:parts_tab" : "=r"(p));',
          '#endif',
          '    return *p;',
          '}'] : []),
        'int main(void) {',
        '    tmpl_fn();',
        '    tmpl_fn();',
        labels ? '    def();\n    printf("%d %d %llu\\n", use_static(), calls, use());' : '    printf("%d %d\\n", use_static(), calls);',
        '    return 0;',
        '}', ''].join('\n');
      const env = { ...process.env, AXIOM_PARTS: '3' };
      for (const [labels, want] of [[false, '10 2\n'], [true, '10 2 42\n']]) {
        const f = path.join(dir, `parts_asm${labels ? '2' : ''}.c`);
        fs.writeFileSync(f, prog(labels));
        const o = path.join(dir, `parts_asm${labels ? '2' : ''}`);
        const c = spawnSync(compiler, ['build', f, '--c-std=gnu17', '-O2', '-o', o, nativeTarget], { encoding: 'utf8', env });
        if (c.status) return c.stderr;
        const r = hostRun(o);
        if (r.status !== 0 || r.stdout.replace(/\r\n/g, '\n') !== want) return `status ${r.status}:\n${r.stdout}${r.stderr}`;
      }
      return null;
    },
    '--emit=ir': () => {
      prepare();
      const o = path.join(dir, 'p.ir');
      const c = spawnSync(compiler, ['build', src, '--emit=ir', '-o', o, ...targetFlags], { encoding: 'utf8' });
      if (c.status) return c.stderr;
      const text = fs.readFileSync(o, 'utf8');
      return /main/.test(text) && /global/.test(text) ? null : `IR without main:\n${text.slice(0, 200)}`;
    },
    'axiom version': () => {
      const v = /pub let VERSION: \[\]u8 = "([^"]+)"/.exec(fs.readFileSync(path.join(root, 'cmd/axiom/src/version.ax'), 'utf8'))[1];
      const c = spawnSync(compiler, ['version'], { encoding: 'utf8' });
      return c.status === 0 && c.stdout.startsWith(`axiom ${v}`) ? null : `version: ${c.stdout}${c.stderr}`;
    },
    // the compiler's unit tests: unit/compiler.ax imports every module of
    // cmd/axiom/src that has test blocks (so that none is left out)
    'cmd/axiom/src unit tests': () => {
      const drv = path.join(root, 'cmd/axiom/internal/tests/unit/compiler.ax');
      const imported = new Set([...fs.readFileSync(drv, 'utf8').matchAll(/^import "\.\.\/\.\.\/\.\.\/src\/(.*?)"/gm)].map((m) => m[1]));
      const srcDir = path.join(root, 'cmd/axiom/src');
      const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ax') ? [path.join(d, e.name)] : []);
      const missing = walk(srcDir).filter((f) => /^test "/m.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(srcDir, f)).filter((f) => !imported.has(f));
      if (missing.length) return `modules with tests that unit/compiler.ax does not import: ${missing.join(', ')}`;
      const c = spawnSync(compiler, ['test', drv, '--allow-unmarked', ...targetFlags], { encoding: 'utf8' });
      return c.status === 0 && /\n\d+ passed, 0 failed/.test(c.stdout) ? null : `${c.stdout}${c.stderr}`;
    },
    // --coverage=afl (spec §16.9): an instrumented program runs as usual, and
    // under afl-showmap (when installed) its two inputs, taking different
    // branches, cover different edges.
    '--coverage=afl: runs as usual, and afl-showmap sees the branches': () => {
      if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) || process.env.AXIOM_NATIVE_TARGET) {
        return { skip: true, reason: 'a Linux host, not cross testing' };
      }
      prepare();
      const f = path.join(dir, 'cov.ax');
      fs.writeFileSync(f, [
        'import "std/io" as io;', 'import "std/os" as os;', '',
        'fn classify(s: []u8) []u8 {',
        '    if (s.len > 1) and (s[0] == \'a\') and (s[1] == \'b\') {', '        return "ab";', '    }',
        '    let mut n: usize = 0;', '    for c in s {', '        if c == \'x\' {', '            n += 1;', '        }', '    }',
        '    if n > 2 {', '        return "many";', '    }', '    return "other";', '}', '',
        'export fn main() i32 {', '    let s = (os.arg(1) catch return 1) ?? return 1;',
        '    io.stdout().write_all(classify(s.items())) catch return 1;', '    return 0;', '}', ''].join('\n'));
      const o = path.join(dir, 'cov');
      const c = spawnSync(compiler, ['build', f, '--coverage=afl', '-o', o, '--target=native', ...extraFlags], { encoding: 'utf8' });
      if (c.status) return c.stderr;
      for (const [arg, want] of [['ab', 'ab'], ['xxxx', 'many']]) {
        const r = spawnSync(o, [arg], { encoding: 'utf8' });
        if (r.status !== 0 || r.stdout.replace(/\r\n/g, '\n') !== want) return `${arg}: status ${r.status}: ${r.stdout}${r.stderr}`;
      }
      if (spawnSync('afl-showmap', ['-h']).error) return { skip: true, reason: 'ran; no afl-showmap to check the coverage' };
      const edges = [];
      for (const arg of ['ab', 'xxxx']) {
        const m = path.join(dir, `cov-${arg}.map`);
        const r = spawnSync('afl-showmap', ['-q', '-o', m, '--', o, arg], { encoding: 'utf8', timeout: 60000 });
        if (r.status !== 0 || !fs.existsSync(m)) return `afl-showmap ${arg}: status ${r.status}: ${r.stdout}${r.stderr}`;
        edges.push(new Set(fs.readFileSync(m, 'utf8').split('\n').filter((l) => l).map((l) => l.split(':')[0])));
      }
      if (edges[0].size < 10 || edges[1].size < 10) return `few edges: ${edges[0].size}, ${edges[1].size}`;
      const only = (a, b) => [...a].filter((e) => !b.has(e)).length;
      return only(edges[0], edges[1]) && only(edges[1], edges[0]) ? null : 'both inputs cover the same edges';
    },
    '--coverage=afl for wasm32 is E9001': () => {
      prepare();
      const c = spawnSync(compiler, ['build', src, '--coverage=afl', '--target=wasm32', '--format=agent-json', '-o', path.join(dir, 'x.wasm')],
        { encoding: 'utf8' });
      return c.status === 2 && /"E9001".*--coverage=afl is not supported/.test(c.stdout) ? null : `${c.status}: ${c.stdout}${c.stderr}`;
    },
    'unknown target is E9002': () => {
      prepare();
      const c = spawnSync(compiler, ['build', src, '--target=vax', '--format=agent-json', '-o', path.join(dir, 'x')], { encoding: 'utf8' });
      return c.status === 2 && /"E9002"/.test(c.stdout) ? null : `${c.status}: ${c.stdout}${c.stderr}`;
    },
    'axiom new over an existing directory is E9005': () => {
      prepare();
      const c = spawnSync(compiler, ['new', 'flags', '--format=agent-json'], { encoding: 'utf8', cwd: tmp });
      return c.status !== 0 && /"E9005"/.test(c.stdout) ? null : `${c.status}: ${c.stdout}${c.stderr}`;
    },
  }, { timed: false });
}

// axiom update, of an install from a release archive: from a mirror in a
// directory (AXIOM_UPDATE_URL), whose release 9.9.9 is a script that says so.
{
  const dir = path.join(tmp, 'update');
  const plat = { linux: 'linux', darwin: 'macos' }[process.platform];
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const has = (tool) => spawnSync(tool, ['--version']).status === 0;
  const update = (exe, ...args) => spawnSync(exe, ['update', ...args, '--format=agent-json'], {
    encoding: 'utf8', env: { ...process.env, AXIOM_UPDATE_URL: `file://${path.join(dir, 'mirror')}` } });
  const install = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    const inst = path.join(dir, 'inst');
    fs.mkdirSync(path.join(inst, 'bin'), { recursive: true });
    fs.copyFileSync(compiler, path.join(inst, 'bin/axiom'));
    fs.chmodSync(path.join(inst, 'bin/axiom'), 0o755);
    fs.symlinkSync(path.join(root, 'std'), path.join(inst, 'std'));
    fs.symlinkSync(path.join(root, 'lib'), path.join(inst, 'lib'));
    fs.writeFileSync(path.join(inst, 'RELEASE-NOTES.md'), 'old\n');
    // the release
    const name = `axiom-9.9.9-${plat}-${arch}`;
    const rel = path.join(dir, 'rel', name);
    fs.mkdirSync(path.join(rel, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(rel, 'std'));
    fs.writeFileSync(path.join(rel, 'bin/axiom'), '#!/bin/sh\necho "axiom 9.9.9"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(rel, 'std/mem.ax'), '');
    fs.mkdirSync(path.join(rel, 'lib'));
    fs.writeFileSync(path.join(rel, 'lib/README.md'), 'new\n');
    fs.writeFileSync(path.join(rel, 'RELEASE-NOTES.md'), 'new\n');
    const down = path.join(dir, 'mirror/releases/download/v9.9.9');
    fs.mkdirSync(down, { recursive: true });
    const archive = path.join(down, `${name}.tar.gz`);
    const t = spawnSync('tar', ['-czf', archive, '-C', path.join(dir, 'rel'), name], { encoding: 'utf8' });
    if (t.status) throw new Error(`tar: ${t.stderr}`);
    const sum = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    fs.writeFileSync(path.join(down, 'SHA256SUMS'), `${sum}  ${name}.tar.gz\n`);
    return path.join(inst, 'bin/axiom');
  };
  const skip = () => {
    if (!plat || !arch || process.env.AXIOM_NATIVE_TARGET) return { skip: true, reason: 'Linux and macOS hosts' };
    if (!has('curl') || !has('tar')) return { skip: true, reason: 'no curl or tar' };
    return null;
  };
  const code = (r, status, c) => r.status === status && r.stdout.includes(`"${c}"`) ? null : `${r.status}: ${r.stdout}${r.stderr}`;
  await section('axiom update', {
    'a release install refuses HEAD, in any case, and a non-version (E9001)': () => {
      const s = skip();
      if (s) return s;
      const exe = install();
      return code(update(exe, 'HEAD'), 2, 'E9001') ?? code(update(exe, 'Head'), 2, 'E9001') ??
        code(update(exe, '0.2'), 2, 'E9001');
    },
    'a release that does not exist, or does not match its checksum, changes nothing (E9008)': () => {
      const s = skip();
      if (s) return s;
      const exe = install();
      const sums = path.join(dir, 'mirror/releases/download/v9.9.9/SHA256SUMS');
      fs.writeFileSync(sums, fs.readFileSync(sums, 'utf8').replace(/^./, (c) => (c === '0' ? '1' : '0')));
      const e = code(update(exe, '9.9.8'), 1, 'E9008') ?? code(update(exe, 'v9.9.9'), 1, 'E9008');
      if (e) return e;
      const v = spawnSync(exe, ['version'], { encoding: 'utf8' }).stdout;
      return v.startsWith('axiom 9.9.9') || fs.readdirSync(path.join(dir, 'inst')).some((f) => f.startsWith('.axiom-update'))
        ? `changed the install: ${v}` : null;
    },
    'a mirror that would be an option, an update running, or one left unfinished: refused': () => {
      const s = skip();
      if (s) return s;
      const exe = install();
      const bad = spawnSync(exe, ['update', '9.9.9', '--format=agent-json'], {
        encoding: 'utf8', env: { ...process.env, AXIOM_UPDATE_URL: '--upload-pack=touch /tmp/x' } });
      let e = code(bad, 2, 'E9001');
      if (e) return `mirror: ${e}`;
      const inst = path.join(dir, 'inst');
      fs.mkdirSync(path.join(inst, '.axiom-update.lock'));
      e = code(update(exe, '9.9.9'), 1, 'E9008');
      if (e) return `lock: ${e}`;
      fs.rmdirSync(path.join(inst, '.axiom-update.lock'));
      fs.mkdirSync(path.join(inst, '.axiom-update-0123/old'), { recursive: true });
      e = code(update(exe, '9.9.9'), 1, 'E9008');
      if (e) return `unfinished: ${e}`;
      const v = spawnSync(exe, ['version'], { encoding: 'utf8' }).stdout;
      return v.startsWith('axiom 9.9.9') ? `updated anyway: ${v}` : null;
    },
    'a release install updates to a release': () => {
      const s = skip();
      if (s) return s;
      const exe = install();
      const r = update(exe, '9.9.9');
      if (r.status) return `${r.status}: ${r.stdout}${r.stderr}`;
      const v = spawnSync(exe, ['version'], { encoding: 'utf8' }).stdout;
      const notes = fs.readFileSync(path.join(dir, 'inst/RELEASE-NOTES.md'), 'utf8');
      const left = fs.readdirSync(path.join(dir, 'inst')).filter((f) => f.startsWith('.axiom-update'));
      const libNew = fs.readFileSync(path.join(dir, 'inst/lib/README.md'), 'utf8') === 'new\n';
      return v === 'axiom 9.9.9\n' && notes === 'new\n' && libNew && !left.length && fs.existsSync(path.join(root, 'std/mem.ax')) &&
        fs.existsSync(path.join(root, 'lib/README.md')) ? null : `version ${v}, notes ${notes}, lib/ updated ${libNew}, left ${left}`;
    },
  }, { timed: false });
}

// The compiler reaches the system only through the host ABI, so
// it must stay buildable for WebAssembly: no libc, no 64-bit
// usize assumptions.
if (!skipPlatform) {
  await section('', {
    'cmd/axiom/src checks for wasm32': () => {
      const c = spawnSync(compiler, ['check', path.join(root, 'cmd/axiom/src/main.ax'), '--target=wasm32', '--allow-unmarked'], { encoding: 'utf8' });
      return c.status !== 0 ? `\n${c.stdout}${c.stderr}` : null;
    },
  }, { timed: false });
}

// A copy of the standard library under the working directory (as when
// testing a checkout of std without --std) is not the library: with the
// address sanitizer, which links the library's std/mem, its modules must not
// clash with the library's in separate compilation.
await section('', {
  'std copy under the working directory [--sanitize=address]': () => {
    const dir = path.join(tmp, 'stdcopy');
    fs.mkdirSync(path.join(dir, 'std'), { recursive: true });
    fs.copyFileSync(path.join(root, 'std/mem.ax'), path.join(dir, 'std/mem.ax'));
    fs.cpSync(path.join(root, 'std/mem'), path.join(dir, 'std/mem'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'std/app.ax'), [
      'import "mem.ax" as mem;', '',
      'export fn main() i32 {',
      '    let b = mem.alloc.[u8](100) catch return 1;',
      '    b[99] = 7;',
      '    let v = b[99];',
      '    unsafe(mem.free(b));',
      '    return @as(i32, v) - 7;',
      '}', ''].join('\n'));
    const out = path.join(tmp, 'stdcopy-prog' + (native ? '' : '.wasm'));
    const c = spawnSync(compiler, ['build', 'std/app.ax', '-o', out, '--allow-unmarked', '--sanitize=address', '--units=module', ...targetFlags],
      { encoding: 'utf8', cwd: dir, env: { ...process.env, AXIOM_CACHE: path.join(tmp, 'stdcopy-cache') } });
    if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
    const r = hostRun(out);
    return r.status !== 0 ? `exit status ${r.status}:\n${r.stderr}` : null;
  },
}, { timed: false });

// The libraries (spec §4.1): `import "lib/..."` resolves from the directory
// named lib beside the standard library's, which the internal rule covers as
// it does std (and which may import std/internal), whose modules show as
// lib/..., whose tests a program's run does not, and which `axiom doc` and
// `axiom fmt` know.
await section('spec §4.1', {
  'lib/ beside std/: imports, internal modules, tests, doc and fmt': () => {
    const dir = path.join(tmp, 'libtier');
    fs.rmSync(dir, { recursive: true, force: true });
    const write = (files) => {
      for (const [n, t] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true });
        fs.writeFileSync(path.join(dir, n), t);
      }
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(path.join(root, 'std'), path.join(dir, 'std'));
    write({
      'lib/greet.ax': '// lib/greet.ax - greetings.\n\nimport "internal/word.ax" as w;\nimport "std/internal/math/core" as k;\n\n' +
        '/// The greeting\'s length, and an errno value.\npub fn size() i32 {\n    return @int_cast(i32, w.WORD.len) + k.EDOM;\n}\n\n' +
        'test "a library\'s test, which a program\'s does not run" {\n    @expect(false);\n}\n',
      'lib/internal/word.ax': 'pub let WORD: []u8 = "hello";\n',
      'app/main.ax': 'import "lib/greet" as greet;\n\nexport fn main() i32 {\n    return greet.size() - 38;\n}\n\ntest "own" {\n    @expect(greet.size() == 38);\n}\n',
      'app/internal.ax': 'import "lib/internal/word" as w;\n\nexport fn main() i32 {\n    return @int_cast(i32, w.WORD.len);\n}\n',
      'app/runtime.ax': 'import "std/internal/math/core" as k;\n\nexport fn main() i32 {\n    return k.EDOM;\n}\n',
      'app/missing.ax': 'import "lib/nothing" as n;\n\nexport fn main() i32 {\n    return n.X;\n}\n',
      'app/escape.ax': 'import "lib/../std/io" as io;\n\nexport fn main() i32 {\n    return 0;\n}\n',
      'app/tidy.ax': 'export fn main() i32 {\n    return greet.size() - 38;\n}\n',
    });
    const std = path.join(dir, 'std');
    const app = path.join(dir, 'app');
    const ax = (args) => spawnSync(compiler, [...args, `--std=${std}`], { encoding: 'utf8', cwd: app });
    const out = path.join(dir, 'main' + (native ? '' : '.wasm'));
    let c = ax(['build', 'main.ax', '-o', out, ...targetFlags]);
    if (c.status !== 0) return `main.ax: ${c.stdout}${c.stderr}`;
    const r = hostRun(out);
    if (r.status !== 0) return `main.ax ran: exit ${r.status} ${r.stderr}`;
    c = ax(['test', 'main.ax', '--format=agent-json', '--sanitize=none']);
    let j = null;
    try { j = JSON.parse(c.stdout); } catch { return `test main.ax: ${c.stdout}${c.stderr}`; }
    if (j.status !== 'pass' || j.tests.map((t) => t.name).join() !== 'own') return `test main.ax ran: ${c.stdout}`;
    const err = (f, code, text) => {
      const e = ax(['check', f]);
      return e.status === 1 && e.stderr.includes(`error[${code}]`) && e.stderr.includes(text) ? null : `${f}: status ${e.status}:\n${e.stderr}`;
    };
    const p = err('internal.ax', 'E0219', "'lib/internal/word.ax' is internal: only modules under 'lib' may import it") ||
      err('runtime.ax', 'E0219', "only modules under 'std' or 'lib' may import it") ||
      err('missing.ax', 'E0211', 'lib/nothing') || err('escape.ax', 'E0218', 'must name a module in the libraries');
    if (p) return p;
    c = ax(['doc', 'lib']);
    if (c.status !== 0 || c.stdout !== 'lib/greet  greetings.\n') return `doc lib: ${c.status} ${c.stdout}${c.stderr}`;
    c = ax(['doc', 'lib/greet.size']);
    if (c.status !== 0 || !c.stdout.startsWith('lib/greet.size\npub fn size() i32\n')) return `doc lib/greet.size: ${c.stdout}${c.stderr}`;
    c = spawnSync(compiler, ['fmt', 'tidy.ax', '--stdout'], { encoding: 'utf8', cwd: app, env: { ...process.env, AXIOM_STD: std } });
    if (c.status !== 0 || !c.stdout.startsWith('import "lib/greet" as greet;\n\n')) return `fmt tidy.ax: ${c.stdout}${c.stderr}`;
    return null;
  },
}, { timed: false });

// Nesting limit (spec §3): expressions, types and blocks nest at most 1000
// levels deep, counting a chain of operators or of postfix operations as one
// level for each link. A program 900 levels deep builds and runs; one 1100
// levels deep is E0110, not a crash.
{
  const fn = (body, before = '') => `${before}export fn main() i32 {\n    let x: i32 = 0;\n${body}\n}\n`;
  const shapes = {
    parens: (n) => fn(`    return ${'('.repeat(n)}x${')'.repeat(n)};`),
    'unary operators': (n) => fn(`    return ${'- '.repeat(n & ~1)}x;`),
    'an operator chain': (n) => fn(`    return ${Array(n).fill('x').join(' + ')};`),
    'nested operator chains': (n) => {
      let e = 'x';
      for (let i = 0; i < n / 10; i++) e = `(${[e, ...Array(9).fill('x')].join(' + ')})`;
      return fn(`    return ${e};`);
    },
    'a postfix chain': (n) => fn(`    let mut a = N.{ n: unsafe(@ptr_from_int(*N, 8)), v: x };\n    a.n = &a;\n    return a${'.n'.repeat(n)}.v;`,
      'struct N {\n    n: *N,\n    v: i32,\n}\n\n'),
    blocks: (n) => fn(`    let mut y: i32 = 0;\n    ${'{'.repeat(n)}y += 1;${'}'.repeat(n)}\n    return y - 1;`),
    types: (n) => fn('    return x;', `fn f(p: ${'*'.repeat(n)}i32) void {\n}\n\n`),
  };
  const cases = {};
  for (const [name, gen] of Object.entries(shapes)) {
    cases[`${name}, 900 levels deep`] = () => {
      const f = path.join(tmp, `nest-ok-${name.replace(/ /g, '_')}.ax`);
      fs.writeFileSync(f, gen(900));
      const out = f.replace(/\.ax$/, native ? '' : '.wasm');
      const c = spawnSync(compiler, ['build', f, '-o', out, ...targetFlags, ...axFlags()], { encoding: 'utf8' });
      if (c.status !== 0) return `build failed (status ${c.status}):\n${c.stdout}${c.stderr}`.slice(0, 2000);
      const r = hostRun(out);
      return r.status !== 0 ? `exit status ${r.status}:\n${r.stderr}` : null;
    };
    cases[`${name}, 1100 levels deep`] = () => {
      const f = path.join(tmp, `nest-deep-${name.replace(/ /g, '_')}.ax`);
      fs.writeFileSync(f, gen(1100));
      const c = spawnSync(compiler, ['check', f, '--format=agent-json'], { encoding: 'utf8' });
      let codes = [];
      try { codes = JSON.parse(c.stdout).diagnostics.map((x) => x.code); } catch { return `bad output (status ${c.status}):\n${c.stdout}${c.stderr}`.slice(0, 2000); }
      return codes[0] === 'E0110' && codes.filter((x) => x === 'E0110').length === 1 ? null : `diagnostics: ${codes.join(', ')}`;
    };
  }
  await section('nesting limit', cases, { timed: false });
}

// Garbage in: a run of characters that are not Axiom is one E0002; the
// parser's placeholder for a missing name leads to no more errors (it is
// not "already declared", does not "shadow"); and at most 1000 diagnostics
// are shown, with the number left out (spec §16.3). The compilers took
// seconds and printed hundreds of megabytes for files like these.
{
  const cases = {};
  const check = (src, name) => {
    const f = path.join(tmp, `garbage-${name}.ax`);
    fs.writeFileSync(f, src);
    const t0 = Date.now();
    const c = spawnSync(compiler, ['check', f, '--format=agent-json'], { encoding: 'utf8', maxBuffer: 1 << 26 });
    try { return { j: JSON.parse(c.stdout), ms: Date.now() - t0 }; } catch { return { err: `bad output (status ${c.status}):\n${c.stdout}${c.stderr}`.slice(0, 2000) }; }
  };
  cases['a run of control characters is one error'] = () => {
    const r = check(`fn f() u64 {\n    return 3;\n}\n${'\x1b'.repeat(20000)}\n`, 'run');
    if (r.err) return r.err;
    const codes = r.j.diagnostics.map((x) => x.code);
    return codes.length === 1 && codes[0] === 'E0002' ? null : `diagnostics: ${codes.slice(0, 20).join(', ')} (${codes.length})`;
  };
  cases['no errors about the placeholder for a missing name'] = () => {
    const r = check(`export fn f(${','.repeat(600)}) void {\n    let = 1;\n    let = 2;\n}\n`, 'names');
    if (r.err) return r.err;
    const bad = r.j.diagnostics.filter((x) => x.message.includes('<error>') || x.code === 'E0801');
    return bad.length === 0 ? null : `${bad.length} cascading: ${bad[0].code} ${bad[0].message}`;
  };
  cases['a long list of missing names is not checked in pairs'] = () => {
    // (20000 parameters the parser could not read: in pairs, 2e8 comparisons)
    const r = check(`fn f(${','.repeat(20000)}) void {\n}\nstruct S {\n${'    : u8,\n'.repeat(5000)}}\n`, 'pairs');
    if (r.err) return r.err;
    return r.ms < 5000 ? null : `took ${r.ms} ms`;
  };
  cases['at most 1000 diagnostics are shown'] = () => {
    const r = check(`fn f() void {\n${'    x;\n'.repeat(3000)}}\n`, 'many');
    if (r.err) return r.err;
    const n = r.j.diagnostics.length;
    return n === 1000 && r.j.omitted === 2000 ? null : `${n} shown, omitted ${r.j.omitted}`;
  };
  await section('garbage in', cases, { timed: false });
}

// One error per mistake (spec §16.2): a declaration with a syntax error is
// poisoned (one E0100, its body not checked, no fixes in it), and the parser
// resumes at the next declaration; an unknown name, field or method comes
// with the nearest names, and the nearest as a suggestion when it is the
// only one within two edits.
{
  const cases = {};
  const check = (src, name) => {
    const f = path.join(tmp, `one-${name}.ax`);
    fs.writeFileSync(f, src);
    const c = spawnSync(compiler, ['check', f, '--format=agent-json'], { encoding: 'utf8' });
    try { return JSON.parse(c.stdout).diagnostics.filter((x) => x.severity === 'error'); } catch { return `bad output (status ${c.status}):\n${c.stdout}${c.stderr}`; }
  };
  const codes = (want, src, name) => () => {
    const ds = check(src, name);
    if (typeof ds === 'string') return ds;
    const got = ds.map((x) => `${x.code}@${x.span.start_line}`).join(' ');
    return got === want ? null : `expected ${want}, got ${got}`;
  };
  cases['two syntax errors in one function are one error'] = codes('E0100@2',
    'fn f() i32 {\n    let x = ;\n    let y = ;\n    return 1;\n}\n', 'two');
  cases['each function reports its own syntax error'] = codes('E0100@2 E0100@7',
    'fn f() i32 {\n    let x = ;\n    return 1;\n}\n\nfn g() i32 {\n    let y = ;\n    return 2;\n}\n', 'each');
  cases['a poisoned body is not checked, its signature is'] = codes('E0100@2 E0412@7',
    'fn f(x: i32) i32 {\n    let a: bool = 1 +;\n    return x;\n}\n\nfn g() bool {\n    return f(1);\n}\n', 'body');
  cases['a missing brace ends the declaration at the next one'] = codes('E0100@7 E0412@8',
    'fn f() i32 {\n    if true {\n        return 1;\n    return 2;\n}\n\nfn g() void {\n    let x: i32 = "s";\n}\n',
    'brace');
  cases['a method has its own syntax error, and the others are checked'] = codes('E0100@4 E0412@8',
    'struct S {\n    a: i32,\n    fn f(self: Self) i32 {\n        let = 1;\n        return self.a;\n    }\n    fn g(self: Self) bool {\n        return self.a;\n    }\n}\n', 'method');
  cases['no fix in a poisoned declaration'] = () => {
    const ds = check('fn f(x: i32) i32 {\n    let a = x + 1 << 2;\n    let = 1;\n    return a;\n}\n', 'nofix');
    if (typeof ds === 'string') return ds;
    const got = ds.map((x) => `${x.code}:${x.fixes.length}`).join(' ');
    return got === 'E0150:0 E0100:0' ? null : `got ${got}`;
  };
  const near = (src, name, wantNote, wantFix) => () => {
    const ds = check(src, name);
    if (typeof ds === 'string') return ds;
    if (ds.length !== 1) return `${ds.length} errors: ${ds.map((x) => x.code).join(' ')}`;
    const notes = ds[0].notes.map((n) => n.message);
    if (!notes.some((n) => n.includes(wantNote))) return `notes: ${JSON.stringify(notes)}`;
    const fixes = ds[0].fixes.map((x) => `${x.applicability}:${x.edits.map((e) => e.replacement).join()}`);
    return fixes.join(' ') === (wantFix ? `suggestion:${wantFix}` : '') ? null : `fixes: ${fixes.join(' ')}`;
  };
  cases['an unknown name: the nearest local'] = near('fn f(count: i32) i32 {\n    return coutn + 1;\n}\n', 'local',
    "did you mean 'count'? count: i32", 'count');
  cases['an unknown field: the nearest field'] = near('struct P {\n    x_pos: i32,\n}\n\nfn f(p: P) i32 {\n    return p.x_pso;\n}\n',
    'field', "did you mean 'x_pos'? x_pos: i32", 'x_pos');
  cases['a name a module does not declare: the nearest, with its signature'] = near(
    'import "std/fmt" as fmt;\n\nexport fn main() i32 {\n    fmt.println("hi", []) catch return 1;\n    return 0;\n}\n', 'module',
    "did you mean 'print'? fn print(", 'print');
  cases['two names as near: notes, no fix'] = near('fn f(abc: i32, abd: i32) i32 {\n    return abe;\n}\n', 'two-near',
    "did you mean 'abc'?", null);
  cases['the editor completes in a poisoned body (`p.` being typed)'] = () => {
    const f = path.join(tmp, 'one-complete.ax');
    fs.writeFileSync(f, 'struct P {\n    xpos: i32,\n}\n\nfn f(p: P) i32 {\n    let a = p.\n    return 1;\n}\n');
    const c = spawnSync(compiler, ['ide', f, '--query=completion', '--pos=5:14'], { encoding: 'utf8', input: '' });
    return c.stdout.includes('"label":"xpos"') ? null : `completion: ${c.stdout}${c.stderr}`;
  };
  cases['look-alikes of the idioms of other languages are not errors'] = codes('',
    'fn f(a: i64, b: i64, c: i64, d: i64) i64 {\n    if g(a<b, c>(d)) {\n        return a--b;\n    }\n    return 0;\n}\n\nfn g(x: bool, y: bool) bool {\n    return x and y;\n}\n', 'alike');
  await section('one error per mistake', cases, { timed: false });
}

// The C parser (docs/c-frontend.md; the compiler only): each
// cmd/axiom/internal/tests/c/parse/<name>.c gives the tree in <name>.ast
// (--emit=c-ast), or with `/* expect-error: C2xxx */` directives exactly
// those errors (`/* expect-errors */`: some, any). `/* flags: ... */` adds
// options. Then robustness: truncated copies of the tests, unbalanced
// brackets, deep nesting and token soup end with diagnostics, not a crash.
{
  const dir = path.join(root, 'cmd/axiom/internal/tests/c/parse');
  const cfiles = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.c')).sort().map((f) => path.join(dir, f)) : [];
  const cdirectives = (src) => ({
    flags: [...src.matchAll(/\/\* flags: (.*?) \*\//g)].flatMap((m) => m[1].split(' ')),
    errors: [...src.matchAll(/\/\* expect-error: (C\d{4}) \*\//g)].map((m) => m[1]),
    anyErrors: /\/\* expect-errors \*\//.test(src),
  });
  // The compiler on file f: { status, codes, out } (codes of the errors), or a problem.
  // (the tree on standard output when there are no errors, the diagnostics' JSON when there are)
  const parseC = (f, flags) => {
    const c = spawnSync(compiler, ['build', f, '--emit=c-ast', '--format=agent-json', ...flags], { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 28 });
    if (c.error) return `${c.error.code || c.error}`;
    if (c.status !== 0 && c.status !== 1) return `status ${c.status} (signal ${c.signal}):\n${c.stdout.slice(0, 2000)}${c.stderr.slice(0, 2000)}`;
    const nl = c.status === 0 ? c.stdout.indexOf('\n') : c.stdout.length;
    let codes = [];
    try { codes = JSON.parse(c.stdout.slice(0, nl)).diagnostics.filter((x) => x.severity === 'error').map((x) => x.code); } catch { return `bad output (status ${c.status}):\n${c.stdout.slice(0, 2000)}${c.stderr}`; }
    return { status: c.status, codes, out: c.stdout.slice(nl + 1) };
  };
  const cases = byFile(cfiles, '', (f) => {
    const src = fs.readFileSync(f, 'utf8');
    const d = cdirectives(src);
    const r = parseC(f, d.flags);
    if (typeof r === 'string') return r;
    if (d.anyErrors) return r.status === 1 && r.codes.length ? null : 'expected errors, but there were none';
    if (d.errors.length) {
      const want = [...d.errors].sort().join(', '), got = [...r.codes].sort().join(', ');
      return want === got ? null : `expected errors [${want}], got [${got}]:\n${r.out.slice(0, 3000)}`;
    }
    if (r.status !== 0) return `errors [${r.codes.join(', ')}]:\n${r.out.slice(0, 3000)}`;
    const want = fs.readFileSync(f.replace(/\.c$/, '.ast'), 'utf8');
    return r.out === want ? null : `tree mismatch\n--- expected\n${want}\n--- got\n${r.out}`;
  });
  const write = (name, text) => {
    const f = path.join(tmp, `cparse-${name}.c`);
    fs.writeFileSync(f, text);
    return f;
  };
  // ends with errors (any, or exactly one `code` when given), in a few seconds at most
  const fails = (name, text, code, flags = []) => () => {
    const t0 = Date.now();
    const r = parseC(write(name, text), flags);
    if (typeof r === 'string') return r;
    if (Date.now() - t0 > 10000) return `took ${Date.now() - t0} ms`;
    if (r.status !== 1 || !r.codes.length) return 'no errors';
    if (code && (r.codes.length !== 1 || r.codes[0] !== code)) return `expected one ${code}, got [${r.codes.slice(0, 20).join(', ')}]`;
    return null;
  };
  const passes = (name, text, flags = []) => () => {
    const r = parseC(write(name, text), flags);
    if (typeof r === 'string') return r;
    return r.status === 0 ? null : `errors [${r.codes.slice(0, 20).join(', ')}]`;
  };
  const fn = (body) => `int f(int x) {\n${body}\n}\n`;
  const deep = {
    parentheses: (n) => fn(`return ${'('.repeat(n)}x${')'.repeat(n)};`),
    'unary operators': (n) => fn(`return ${'- '.repeat(n)}x;`),
    casts: (n) => fn(`return ${'(int)'.repeat(n)}x;`),
    'an operator chain': (n) => fn(`return ${Array(n).fill('x').join(' + ')};`),
    assignments: (n) => fn(`${Array(n).fill('x').join(' = ')} = 1; return x;`),
    conditionals: (n) => fn(`return ${'x ? x : '.repeat(n)}x;`),
    'a postfix chain': (n) => fn(`return x${'[0]'.repeat(n)};`),
    blocks: (n) => fn(`${'{'.repeat(n)}x++;${'}'.repeat(n)} return x;`),
    'else-if chains': (n) => fn(`${'if (x) x++; else '.repeat(n)}x--; return x;`),
    initializers: (n) => `int a = ${'{'.repeat(n)}1${'}'.repeat(n)};\n`,
    declarators: (n) => `int ${'('.repeat(n)}a${')'.repeat(n)};\n`,
    'function declarators': (n) => `int a${'(int'.repeat(n)}${')'.repeat(n)};\n`,
    structures: (n) => `${'struct { '.repeat(n)}int x;${' } a;'.repeat(n)}\n`,
    'typeof operands': (n) => `int x;\n${'typeof('.repeat(n)}x${')'.repeat(n)} y;\n`,
    'compound literals': (n) => fn(`return ${'(int[]){ '.repeat(n)}1${' }[0]'.repeat(n)};`),
  };
  for (const [name, gen] of Object.entries(deep)) {
    const flags = name === 'typeof operands' ? ['--c-std=c23'] : [];
    cases[`${name}, 400 levels deep`] = passes(`ok-${name.replace(/ /g, '_')}`, gen(400), flags);
    cases[`${name}, 2000 levels deep, is C2002`] = fails(`deep-${name.replace(/ /g, '_')}`, gen(2000), 'C2002', flags);
  }
  cases['unbalanced brackets'] = fails('unbalanced', `${'int f(void) { ( [ { '.repeat(300)}\nint g(void) { return 0; } ) ] } }\n`);
  cases['only closing brackets'] = fails('closing', ') ] } '.repeat(2000));
  cases['a file of opening braces'] = fails('braces', '{'.repeat(100000));
  // token soup: random tokens from a fixed seed
  {
    const words = ['int', 'char', 'struct', 'union', 'enum', 'typedef', 'static', 'const', 'x', 'y', 'T', '(', ')', '[', ']',
      '{', '}', ';', ',', '*', '=', '+', '?', ':', '.', '->', '...', '1', '"s"', "'c'", 'if', 'else', 'for', 'while', 'do',
      'return', 'case', 'default', 'goto', 'sizeof', '_Generic', '_Atomic', '[[', ']]', '::', 'typeof', 'alignas', '_BitInt'];
    for (let seed = 1; seed <= 6; seed++) {
      let st = seed * 2654435761 >>> 0;
      const rnd = () => ((st = (st * 1103515245 + 12345) >>> 0) >>> 8) % words.length;
      const toks = ['typedef int T;'];
      for (let i = 0; i < 20000; i++) toks.push(words[rnd()]);
      cases[`token soup ${seed}`] = fails(`soup${seed}`, toks.join(' ') + '\n', null, seed % 2 ? ['--c-std=c89'] : ['--c-std=c23']);
    }
  }
  // truncated copies of the tests: diagnostics or a tree, nothing else
  cases['the tests, truncated'] = () => {
    for (const f of cfiles) {
      const src = fs.readFileSync(f, 'utf8');
      const d = cdirectives(src);
      for (const frac of [0.3, 0.6, 0.9]) {
        const cut = Math.floor(src.length * frac);
        const r = parseC(write('cut', src.slice(0, cut)), d.flags);
        if (typeof r === 'string') return `${path.basename(f)} cut at ${cut}: ${r}`;
      }
    }
    return null;
  };
  await section('C parser', cases, { parallel: true, timed: false, slow: true });
}

// `axiom fmt` (spec §16.5). Each
// cmd/axiom/internal/tests/fmt/<name>.ax formats to <name>.expected, which formats to itself;
// --check lists what is not canonical; a file with a syntax error is left
// alone; the repository's own sources are canonical.
if (!skipPlatform) {
  const fdir = path.join(root, 'cmd/axiom/internal/tests/fmt');
  const fmt = (args) => spawnSync(compiler, ['fmt', ...args], { encoding: 'utf8', cwd: root });
  const cases = {};
  for (const f of files(fdir)) {
    const want = f.replace(/\.ax$/, '.expected');
    cases[path.basename(f)] = () => {
      const r = fmt(['--stdout', f]);
      if (r.status !== 0) return `status ${r.status}: ${r.stderr}`;
      if (r.stdout !== fs.readFileSync(want, 'utf8')) return `output differs from ${path.basename(want)}:\n${r.stdout}`;
      const again = fmt(['--check', want]);
      return again.status === 0 ? null : `${path.basename(want)} is not stable: ${again.stdout}${again.stderr}`;
    };
  }
  cases['--check and rewriting'] = () => {
    const f = path.join(tmp, 'messy.ax');
    fs.writeFileSync(f, 'fn  f( ) i32 { return 1 ; }\n');
    const c = fmt(['--check', f]);
    if (c.status !== 1 || c.stdout.trim() !== f) return `--check: status ${c.status}, output ${c.stdout}`;
    const w = fmt([f]);
    if (w.status !== 0) return `rewrite: status ${w.status}: ${w.stderr}`;
    const text = fs.readFileSync(f, 'utf8');
    return text === 'fn f() i32 {\n    return 1;\n}\n' ? null : `rewritten as:\n${text}`;
  };
  cases['syntax errors are reported'] = () => {
    const f = path.join(tmp, 'broken.ax');
    const src = 'fn f() i32 { return 1 }\n';
    fs.writeFileSync(f, src);
    const r = fmt(['--format=agent-json', f]);
    if (r.status !== 1 || !/E0100/.test(r.stdout)) return `status ${r.status}: ${r.stdout}${r.stderr}`;
    return fs.readFileSync(f, 'utf8') === src ? null : 'the file was changed';
  };
  cases['the repository is canonical'] = () => {
    // everything but tests/errors and tests/fmt, whose files are not canonical on purpose
    const tests = fs.readdirSync(path.join(root, 'cmd/axiom/internal/tests'))
      .filter((n) => n !== 'errors' && n !== 'fmt' && (n.endsWith('.ax') ||
        fs.statSync(path.join(root, 'cmd/axiom/internal/tests', n)).isDirectory()))
      .map((n) => `cmd/axiom/internal/tests/${n}`);
    const r = fmt(['--check', 'cmd/axiom/src', 'cmd/axiom/bench', 'std', 'lib', 'examples', 'docs/tour', ...tests]);
    return r.status === 0 ? null : `not canonical:\n${r.stdout}${r.stderr}`;
  };
  await section('fmt', cases, { timed: false });
}

// `axiom doc` (spec §16.10). The outputs of the commands below match
// cmd/axiom/internal/tests/doc/<name>.txt (human) and <name>.json
// (agent-json), for a fixture module (doc/shapes.ax, with a part file and an
// error set from another module) and for std/str; AXIOM_UPDATE_DOC=1
// rewrites them. Every module `axiom doc std` lists has a summary; a module
// that does not compile is documented; W0320 is off by default.
if (!skipPlatform) {
  const ddir = path.join(root, 'cmd/axiom/internal/tests/doc');
  const stdFlag = `--std=${path.join(root, 'std')}`;
  const doc = (args, cwd = root) => spawnSync(compiler, ['doc', ...args, stdFlag], { encoding: 'utf8', cwd });
  const fx = 'cmd/axiom/internal/tests/doc/shapes.ax';
  const goldens = {
    shapes: [[fx], [`${fx}.Point`], [`${fx}.Point.dist`], [`${fx}.Shape`], [`${fx}.Dir`], [`${fx}.circle`],
      [`${fx}.circle_in`], [`${fx}.polygon`], [`${fx}.AnyError`], [`${fx}.LIMIT`], ['--search=circle', fx]],
    str: [['std/str'], ['std/str.split'], ['std/str.Split'], ['std/str.String'], ['std/str.StrError'],
      ['--search=trim', 'std/str']],
  };
  const firstDiff = (got, want) => {
    const g = got.split('\n'), w = want.split('\n');
    const i = g.findIndex((l, k) => l !== w[k]);
    const k = i < 0 ? Math.min(g.length, w.length) : i;
    return `line ${k + 1}:\n  got:      ${g[k] ?? '(end)'}\n  expected: ${w[k] ?? '(end)'}`;
  };
  const cases = {};
  for (const [name, cmds] of Object.entries(goldens)) {
    for (const json of [false, true]) {
      const file = path.join(ddir, `${name}.${json ? 'json' : 'txt'}`);
      cases[path.basename(file)] = () => {
        let text = '';
        for (const c of cmds) {
          const args = json ? [...c, '--format=agent-json'] : c;
          const r = doc(args);
          if (r.status !== 0 || r.stderr) return `axiom doc ${args.join(' ')}: status ${r.status}:\n${r.stderr}${r.stdout}`;
          if (json) {
            let o = null;
            try { o = JSON.parse(r.stdout); } catch { return `axiom doc ${args.join(' ')}: not JSON:\n${r.stdout}`; }
            if (o.schema !== 'axiom-doc/1' || o.status !== 'ok') return `axiom doc ${args.join(' ')}: schema ${o.schema}, status ${o.status}`;
          }
          text += `$ axiom doc ${args.join(' ')}\n${r.stdout}`;
        }
        if (process.env.AXIOM_UPDATE_DOC) {
          fs.writeFileSync(file, text);
          return null;
        }
        const want = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        return text === want ? null : `differs from ${path.basename(file)} (AXIOM_UPDATE_DOC=1 rewrites it): ${firstDiff(text, want)}`;
      };
    }
  }
  cases['every module axiom doc std and axiom doc lib list has a summary'] = () => {
    for (const [tier, least] of [['std', 40], ['lib', 100]]) {
      const r = doc([tier, '--format=agent-json']);
      if (r.status !== 0) return `${tier}: status ${r.status}: ${r.stderr}`;
      const mods = JSON.parse(r.stdout).modules;
      if (mods.length < least) return `${tier}: only ${mods.length} modules listed`;
      if (mods.some((m) => !m.name.startsWith(`${tier}/`))) return `${tier}: a module of another tree listed`;
      if (mods.some((m) => m.name.includes('/internal/') || m.name.includes('/testdata/'))) return `${tier}: internal or testdata modules listed`;
      const missing = mods.filter((m) => !m.summary).map((m) => m.name);
      if (missing.length) return `${tier}: no summary (a first comment block): ${missing.join(' ')}`;
    }
    return null;
  };
  cases['a module that does not compile is documented'] = () => {
    const f = path.join(tmp, 'doc_broken.ax');
    fs.writeFileSync(f, '// doc_broken.ax - a module with errors.\n\n/// One.\npub fn one() i32 {\n    return 1 +;\n}\n\n/// Two.\npub fn two() Missing {\n    return nothing;\n}\n');
    const c = spawnSync(compiler, ['check', f, stdFlag], { encoding: 'utf8' });
    if (c.status !== 1) return `axiom check: status ${c.status}`;
    const r = doc([f]);
    const want = 'a module with errors.\n\npub fn one() i32  // One.\npub fn two() Missing  // Two.\n';
    if (r.status !== 0 || !r.stdout.endsWith(want)) return `status ${r.status}:\n${r.stdout}${r.stderr}`;
    const s = doc([`${f}.two`, '--search=x']);
    return s.status === 2 ? null : `an item as the root of --search: status ${s.status}`;
  };
  cases['pkg:<name> and a package directory'] = () => {
    const dir = path.join(tmp, 'docpkg');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'axiom.toml'), '[package]\nname = "geo"\nversion = "0.1.0"\n');
    fs.writeFileSync(path.join(dir, 'src/lib.ax'), '// geo - geometry.\n\n/// Twice x.\npub fn twice(x: i32) i32 {\n    return x * 2;\n}\n');
    fs.writeFileSync(path.join(dir, 'src/more.ax'), '// more - more geometry.\n\n/// Thrice x.\npub fn thrice(x: i32) i32 {\n    return x * 3;\n}\n');
    const want = 'module pkg:geo (src/lib.ax)\ngeo - geometry.\n\npub fn twice(x: i32) i32  // Twice x.\n';
    const a = doc(['pkg:geo'], dir);
    if (a.status !== 0 || a.stdout !== want) return `pkg:geo: status ${a.status}:\n${a.stdout}${a.stderr}`;
    const b = doc(['pkg:geo/more.thrice'], dir);
    if (b.status !== 0 || !b.stdout.startsWith('pkg:geo/more.thrice\npub fn thrice(x: i32) i32\n\nThrice x.\n')) return `pkg:geo/more.thrice: status ${b.status}:\n${b.stdout}${b.stderr}`;
    const c = doc([dir]);
    if (c.status !== 0 || !c.stdout.startsWith('module pkg:geo')) return `the package directory: status ${c.status}:\n${c.stdout}${c.stderr}`;
    const d = doc(['pkg:nope', '--format=agent-json'], dir);
    return d.status === 1 && JSON.parse(d.stdout).diagnostics[0].code === 'E0214' ? null : `pkg:nope: status ${d.status}: ${d.stdout}`;
  };
  cases['what is not found, and invalid invocations'] = () => {
    const codeOf = (args) => {
      const r = doc([...args, '--format=agent-json']);
      let o = null;
      try { o = JSON.parse(r.stdout); } catch { return `${r.status} (not JSON: ${r.stdout})`; }
      return o.schema === 'axiom-diagnostics/1' ? `${r.status} ${o.diagnostics[0].code}` : `${r.status} ${o.schema}`;
    };
    const want = [[['std/str.nope'], '1 E0202'], [['std/str.Split.nope'], '1 E0202'], [['std/nope'], '1 E0211'],
      [['std/str', '--bogus'], '2 E9001'], [['std/str', 'std/fmt'], '2 E9001']];
    for (const [args, w] of want) {
      const got = codeOf(args);
      if (got !== w) return `axiom doc ${args.join(' ')}: ${got}, expected ${w}`;
    }
    const r = doc(['std/str.splt']);
    return /similar: .*split/.test(r.stderr) ? null : `no suggestion: ${r.stderr}`;
  };
  cases['W0320 is off by default, and --warn=W0320 turns it on'] = () => {
    const warnings = (flags) => {
      const r = spawnSync(compiler, ['check', fx, stdFlag, '--format=agent-json', ...flags], { encoding: 'utf8', cwd: root });
      return JSON.parse(r.stdout).diagnostics.filter((x) => x.code === 'W0320').map((x) => `${path.basename(x.file)}:${x.span.start_line}`);
    };
    const off = warnings([]);
    if (off.length) return `without the flag: ${off.join(' ')}`;
    const on = warnings(['--warn=W0320']).join(' ');
    return on === 'shapes.ax:42 shapes.ax:95' ? null : `with --warn=W0320: ${on}`;
  };
  await section('axiom doc', cases, { timed: false });
}

// Debug information (-g; the compiler only): cmd/axiom/internal/tests/dwarf.mjs
// reads the DWARF of the programs of cmd/axiom/internal/tests/debug, built for
// each target at -O0 and -O2, and checks its structure (units, a subprogram
// and a covering line sequence per function, call frame information per
// function agreeing with the frame tables' calls); that marked lines are in
// the line tables (and C's #line followed); that two builds are the same; and
// that -g changes no code: an ELF executable's loaded bytes, a Mach-O
// executable (the DWARF is in its .dSYM), a WebAssembly module but its
// .debug_* sections, an object's .text are the same as without it.
// debug information: sections/debug.mjs
await debugSection({ root, compiler, tmp, skipPlatform, compileTimeout, section });

// A C program of two translation units over the platform's C library (for the
// macos and windows sections): printf, an atexit function (returning from
// main is calling exit), the arguments, static functions of the same name.
const platformC = (n) => {
  const a = path.join(tmp, `${n}-c-a.c`), b = path.join(tmp, `${n}-c-b.c`);
  fs.writeFileSync(a, 'int printf(const char *, ...);\nint atexit(void (*)(void));\nstatic int f(void) { return 1; }\n' +
    'int g(void);\nstatic void bye(void) { printf("bye\\n"); }\n' +
    'int main(int argc, char **argv) {\n    atexit(bye);\n    printf("%s %d %.2f\\n", argv[1], f() + g(), 2.5);\n    return 3;\n}\n');
  fs.writeFileSync(b, 'static int f(void) { return 40; }\nint g(void) { return f() + 1; }\n');
  return [a, b];
};

// macos, windows, objfmt, packages, axiom lsp, host, gpu: sections/*.mjs
await macosSection({ root, compiler, tmp, skipPlatform, platformC, section });
await windowsSection({ root, compiler, tmp, skipPlatform, platformC, section, peLayout });
await objfmtSection({ root, compiler, tmp, skipPlatform, native, buildOnly, compileTimeout, runTimeout, extraFlags, section });
await packagesSection({ root, compiler, tmp, native, nativeTarget, extraFlags, runNative, runWasm, section });
await lspSection({ compiler, tmp, jobs, section });
await hostSection({ native, section });
if (!native) await gpuSection({ root, compiler, tmp, skipPlatform, compileTimeout, section });

if (listOnly) process.exit(0);
process.exit(summary(() => {
  if (overflowLog) {
    // (--overflow=report: each site once, however many programs reported it)
    const sites = fs.existsSync(overflowLog) ? [...new Set(fs.readFileSync(overflowLog, 'utf8').split('\n').filter((l) => l))].sort() : [];
    console.log(`\n${sites.length} sites overflowed${sites.length ? ':' : ''}`);
    for (const l of sites) console.log(`  ${l}`);
  }
}));
