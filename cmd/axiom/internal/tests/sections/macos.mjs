// The macos cross-build section of the suite (see run.mjs).
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { checkMachO } from '../macho.mjs';
import { checkEhFrame, checkDebug, loadImage, readDwarf } from '../dwarf.mjs';

export default async function macosSection({ root, compiler, tmp, skipPlatform, platformC, section }) {
  if (skipPlatform) return;
  const onMac = process.platform === 'darwin' && os.arch() === 'arm64';
  const out = (n) => path.join(tmp, 'macos-' + n);
  const build = (src, n, extra = [], t = 'aarch64-macos') => spawnSync(compiler, ['build', src, `--target=${t}`, '-o', out(n), ...extra],
    { encoding: 'utf8', cwd: root, env: { ...process.env, AXIOM_CACHE: path.join(tmp, `macos-cache-${t}`) } });
  const check = (src, n, extra, t = 'aarch64-macos') => {
    const c = build(src, n, extra, t);
    if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
    const r = checkMachO(fs.readFileSync(out(n)), { x86_64: t === 'x86_64-macos' });
    if (r.errs.length) return r.errs.join('\n');
    return (fs.statSync(out(n)).mode & 0o111) ? null : 'not executable';
  };
  // x86_64-macos (an Intel Mac, or Apple silicon's translation of it): built
  // and checked; nothing here has run it on a Mac yet
  const onIntelMac = process.platform === 'darwin' && os.arch() === 'x64';
  const x86 = (src, n, extra = []) => check(src, n, extra, 'x86_64-macos');
  await section('macos', {
    'thread-locals and output': () => {
      const src = path.join(tmp, 'macos-hello.ax');
      fs.writeFileSync(src, 'import "std/io" as io;\n\nthreadlocal let mut tl: u64 = 41;\n\nexport fn main() i32 {\n' +
        '    tl += 1;\n    io.stdout().println("hello") catch return 1;\n    return @int_cast(i32, tl) - 42;\n}\n');
      const p = check(src, 'hello', ['-O2']);
      if (p || !onMac) return p;
      const r = spawnSync(out('hello'), [], { encoding: 'utf8' });
      return r.status === 0 && r.stdout === 'hello\n' ? null : `status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    // --macos-tls=platform: the platform's descriptors, no read of the TSD
    // slots (checkTLV), for both processors; never run (needs a Mac)
    'thread-locals of --macos-tls=platform': () => {
      const src = path.join(tmp, 'macos-ptls.ax');
      fs.writeFileSync(src, 'import "std/io" as io;\n\nthreadlocal let mut tl: u64 = 41;\n\nexport fn main() i32 {\n' +
        '    tl += 1;\n    io.stdout().println("hello") catch return 1;\n    return @int_cast(i32, tl) - 42;\n}\n');
      for (const t of ['aarch64-macos', 'x86_64-macos']) {
        const n = `hello-ptls-${t}`;
        const c = build(src, n, ['-O2', '--macos-tls=platform'], t);
        if (c.status !== 0) return `${t}: build failed:\n${c.stdout}${c.stderr}`;
        const r = checkMachO(fs.readFileSync(out(n)), { x86_64: t === 'x86_64-macos', platformTLS: true });
        if (r.errs.length) return `${t}: ${r.errs.join('\n')}`;
        if (!r.tlv) return `${t}: no thread-local descriptors`;
      }
      return null;
    },
    // code of one scheme reaching a variable of the other: a link error, both
    // ways; an undefined thread-local no library defines: one too
    'thread-locals of the two schemes in one link': () => {
      const def = path.join(tmp, 'macos-tls-def.c'), use = path.join(tmp, 'macos-tls-use.c'), obj = out('tls-def.o');
      fs.writeFileSync(def, '_Thread_local int shared_tl = 1;\n');
      fs.writeFileSync(use, 'extern _Thread_local int shared_tl;\nint main(void) { return shared_tl - 1; }\n');
      const o = spawnSync(compiler, ['build', def, '--emit=obj', '--target=aarch64-macos', '-o', obj], { encoding: 'utf8', cwd: root });
      if (o.status !== 0) return `--emit=obj failed:\n${o.stdout}${o.stderr}`;
      const fast = build(use, 'tls-mixed', [obj, '--c-freestanding']);
      if (fast.status === 0 || !/in the runtime's block \(--macos-tls=fast\), but it is the platform's/.test(fast.stderr)) return `fast code and a descriptor:\n${fast.stdout}${fast.stderr}`;
      const p = check(use, 'tls-mixed2', [obj, '--c-freestanding', '--macos-tls=platform']);
      if (p) return `--macos-tls=platform: ${p}`;
      const asm = path.join(tmp, 'macos-tls-asm.c');
      fs.writeFileSync(asm, '_Thread_local long tv;\nint main(void) { long *p; __asm__("adrp %0, tv@TLVPPAGE\\n\\tldr %0, [%0, tv@TLVPPAGEOFF]" : "=r"(p)); return p == 0; }\n');
      const d = build(asm, 'tls-desc-fast', ['--c-std=gnu17', '--c-freestanding']);
      if (d.status === 0 || !/by its descriptor, but it is one of --macos-tls=fast's/.test(d.stderr)) return `a descriptor of a fast variable:\n${d.stdout}${d.stderr}`;
      const undef = path.join(tmp, 'macos-tls-undef.c');
      fs.writeFileSync(undef, 'extern _Thread_local int nowhere_tl;\nint main(void) { return nowhere_tl; }\n');
      const u = build(undef, 'tls-undef', ['--c-freestanding', '--macos-tls=platform']);
      if (u.status === 0 || !/undefined thread-local 'nowhere_tl'/.test(u.stderr)) return `an undefined thread-local:\n${u.stdout}${u.stderr}`;
      return null;
    },
    'examples': () => {
      for (const e of ['wordcount', 'http_server', 'texmath']) {
        const p = check(path.join(root, `examples/${e}/${e}.ax`), e);
        if (p) return `${e}: ${p}`;
      }
      return null;
    },
    'the compiler': () => {
      const p = check(path.join(root, 'cmd/axiom/src/main.ax'), 'axiom', ['-O1', '--allow-unmarked']);
      if (p || !onMac) return p;
      // the Mac-built compiler builds a program that runs
      const src = path.join(tmp, 'macos-hello.ax');
      const c = spawnSync(out('axiom'), ['build', src, '--target=native', `--std=${path.join(root, 'std')}`, '-o', out('hello2')],
        { encoding: 'utf8', cwd: root, env: { ...process.env, AXIOM_CACHE: path.join(tmp, 'macos-cache2') } });
      if (c.status !== 0) return `the Mac compiler failed: ${c.stdout}${c.stderr}`;
      const r = spawnSync(out('hello2'), [], { encoding: 'utf8' });
      return r.status === 0 && r.stdout === 'hello\n' ? null : `status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    'frameworks: Objective-C, Metal, Quartz, GameController, Core Audio (cmd/axiom/internal/tests/macos)': () => {
      const tests = fs.readdirSync(path.join(root, 'cmd/axiom/internal/tests/macos')).filter((f) => f.endsWith('.ax')).sort()
        .map((f) => `cmd/axiom/internal/tests/macos/${f}`);
      for (const f of tests) {
        const c = spawnSync(compiler, ['check', f, '--target=aarch64-macos'], { encoding: 'utf8', cwd: root });
        if (c.status !== 0) return `${f}: check failed:\n${c.stdout}${c.stderr}`;
        if (!onMac) continue;
        const r = spawnSync(compiler, ['test', f, '--target=aarch64-macos'], { encoding: 'utf8', cwd: root,
          env: { ...process.env, AXIOM_CACHE: path.join(tmp, 'macos-cache') } });
        if (r.status !== 0 || !/passed, 0 failed/.test(r.stdout)) return `${f}: status ${r.status}: ${r.stdout}${r.stderr}`;
      }
      return null;
    },
    'examples on Metal: metal, game, trench, swarm': () => {
      for (const e of ['metal', 'game', 'trench', 'swarm']) {
        const p = check(path.join(root, `examples/${e}/${e}.ax`), e, ['-O2']);
        if (p) return `${e}: ${p}`;
        if (!onMac) continue;
        // a frame offscreen (the games play a while by themselves first)
        const png = out(`${e}.png`);
        const r = spawnSync(out(e), ['--png', png, ...(e === 'trench' || e === 'swarm' ? ['--frames', '120'] : [])],
          { encoding: 'utf8', cwd: root, timeout: 120000 });
        if (r.status !== 0) return `${e} --png: status ${r.status}: ${r.stdout}${r.stderr}`;
        const d = fs.readFileSync(png);
        if (d.readUInt32BE(0) !== 0x89504e47 || d.length < 2000) return `${e}: not much of a PNG`;
      }
      return null;
    },
    'a C program: two translation units, the C library': () => {
      const [a, b] = platformC('macos');
      const p = check(a, 'c', [b]);
      if (p || !onMac) return p;
      const r = spawnSync(out('c'), ['x'], { encoding: 'utf8' });
      return r.status === 3 && r.stdout === 'x 42 2.50\nbye\n' ? null : `status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    // the unwind tables (macunwind.ax; macho.mjs checkUnwind decodes them in
    // every check): compact entries, and FDEs in __eh_frame for a function
    // whose stack pointer moves, one with a sibling call before its end and
    // an assembly procedure with .cfi_ rules; the same through Mach-O
    // objects of this compiler (written, read back, linked). And the DWARF of
    // two objects with -g, carried into the .dSYM each at its place
    // (dwrebase.ax): every unit's line table and strings are its own.
    'unwind tables and the .dSYM of several objects (arm64, x86-64)': () => {
      const a = path.join(tmp, 'macos-uw-a.c'), b = path.join(tmp, 'macos-uw-b.c');
      fs.writeFileSync(a, 'int printf(const char *, ...);\nlong g(long);\nlong pr(long);\n' +
        '__attribute__((noinline)) long dyn(int n) { char *p = __builtin_alloca(n); p[0] = (char)n; return g(p[0]) + 1; }\n' +
        '__attribute__((noinline)) long sib(long a) { if (a > 3) return g(a + 1); return g(a) * 2; }\n' +
        'int main(void) { printf("%ld\\n", dyn(10) + sib(5) + pr(2)); return 0; }\n');
      fs.writeFileSync(b, 'struct Q { double d; char c; };\nlong g(long v) { struct Q q = { 1.5, \'a\' }; return v * 2 + q.c; }\n' +
        '__asm__(".globl _pr\\n_pr:\\n.cfi_startproc\\n' +
        '#ifdef __x86_64__\\npushq %rbp\\n.cfi_def_cfa_offset 16\\n.cfi_offset %rbp, -16\\npopq %rbp\\n.cfi_def_cfa_offset 8\\nret\\n' +
        '#else\\nstp x29, x30, [sp, #-16]!\\n.cfi_def_cfa_offset 16\\n.cfi_offset x29, -16\\n.cfi_offset x30, -8\\nldp x29, x30, [sp], #16\\n.cfi_def_cfa_offset 0\\nret\\n#endif\\n' +
        '.cfi_endproc\\n");\n');
      for (const t of ['aarch64-macos', 'x86_64-macos']) {
        const x64 = t.startsWith('x86_64');
        // (the assembly: the C source's asm statement holds both forms; the
        // preprocessor does not reach inside a string, so each target's file says which)
        const bt = path.join(tmp, `macos-uw-b-${t}.c`);
        const src = fs.readFileSync(b, 'utf8').replace(/\\n#ifdef __x86_64__([^]*?)#else([^]*?)#endif/, (m, x, y) => x64 ? x : y);
        fs.writeFileSync(bt, src);
        const obj = out(`uw-b-${t}.o`);
        const c = spawnSync(compiler, ['build', bt, `--target=${t}`, '--c-std=gnu17', '-O2', '-g', '--emit=obj', '-o', obj],
          { encoding: 'utf8', cwd: root });
        if (c.status !== 0) return `${t}: the object: ${c.stdout}${c.stderr}`;
        for (const [n, extra] of [[`uw-${t}`, [bt]], [`uw-o-${t}`, [`--link=${obj}`]]]) {
          const p = check(a, n, ['--c-std=gnu17', '-O2', '-g', ...extra], t);
          if (p) return `${t} ${n}: ${p}`;
          // (the entries of dyn, sib and pr: DWARF's)
          const r = checkMachO(fs.readFileSync(out(n)), { x86_64: x64 });
          if (!r.unwind || r.unwind.dwarf < 3 || r.unwind.none !== 0) return `${t} ${n}: ${JSON.stringify(r.unwind)}`;
          const img = loadImage(fs.readFileSync(path.join(`${out(n)}.dSYM/Contents/Resources/DWARF`, path.basename(out(n)))));
          const { errs } = checkDebug(img);
          if (errs.length) return `${t} ${n}: the .dSYM: ${errs.slice(0, 5).join('\n')}`;
          const names = readDwarf(img).units.map((u) => path.basename(String(u.die.attrs.get(0x03))));
          const want = n.startsWith('uw-o') ? ['macos-uw-a.c', `macos-uw-b-${t}.c`] : ['macos-uw-a.c'];
          if (want.some((w) => !names.includes(w))) return `${t} ${n}: the units are ${names.join(', ')}`;
        }
      }
      return null;
    },
    'axiom test': () => {
      const r = spawnSync(compiler, ['test', path.join(root, 'std/str.ax'), '--target=aarch64-macos'], { encoding: 'utf8', cwd: root });
      if (!onMac) return r.status !== 0 && /E9001/.test(r.stderr) ? null : `axiom test: status ${r.status}: ${r.stderr}`;
      return r.status === 0 && /passed, 0 failed/.test(r.stdout) ? null : `axiom test: status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    'x86_64-macos: thread-locals and output': () => {
      const src = path.join(tmp, 'macos-hello.ax');
      fs.writeFileSync(src, 'import "std/io" as io;\n\nthreadlocal let mut tl: u64 = 41;\n\nexport fn main() i32 {\n' +
        '    tl += 1;\n    io.stdout().println("hello") catch return 1;\n    return @int_cast(i32, tl) - 42;\n}\n');
      const p = x86(src, 'x-hello', ['-O2']);
      if (p || !onIntelMac) return p;
      const r = spawnSync(out('x-hello'), [], { encoding: 'utf8' });
      return r.status === 0 && r.stdout === 'hello\n' ? null : `status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    'x86_64-macos: examples, at -O0 and -O2, with -g': () => {
      for (const e of ['wordcount', 'http_server', 'texmath', 'pi']) {
        for (const o of ['-O0', '-O2']) {
          const p = x86(path.join(root, `examples/${e}/${e}.ax`), `x-${e}${o}`, [o, '-g']);
          if (p) return `${e} ${o}: ${p}`;
          if (!fs.existsSync(`${out(`x-${e}${o}`)}.dSYM`)) return `${e} ${o}: no .dSYM`;
        }
      }
      return null;
    },
    'x86_64-macos: the compiler': () => x86(path.join(root, 'cmd/axiom/src/main.ax'), 'x-axiom', ['-O2', '--allow-unmarked']),
    'x86_64-macos: frameworks checked, examples on Metal built (structs on the stack: lib/os/objc)': () => {
      for (const f of fs.readdirSync(path.join(root, 'cmd/axiom/internal/tests/macos')).filter((n) => n.endsWith('.ax')).sort()) {
        const c = spawnSync(compiler, ['check', `cmd/axiom/internal/tests/macos/${f}`, '--target=x86_64-macos'], { encoding: 'utf8', cwd: root });
        if (c.status !== 0) return `${f}: check failed:\n${c.stdout}${c.stderr}`;
      }
      for (const e of ['metal', 'game']) {
        const p = x86(path.join(root, `examples/${e}/${e}.ax`), `x-${e}`, ['-O2']);
        if (p) return `${e}: ${p}`;
      }
      return null;
    },
    'x86_64-macos: a C program: two translation units, the C library': () => {
      const [a, b] = platformC('macos-x');
      const p = x86(a, 'x-c', [b]);
      if (p || !onIntelMac) return p;
      const r = spawnSync(out('x-c'), ['x'], { encoding: 'utf8' });
      return r.status === 3 && r.stdout === 'x 42 2.50\nbye\n' ? null : `status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    'x86_64-macos: the 64-bit inode functions bound by their variants': () => {
      const c = build(path.join(root, 'examples/wordcount/wordcount.ax'), 'x-inode', [], 'x86_64-macos');
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const r = checkMachO(fs.readFileSync(out('x-inode')));
      for (const f of ['_stat$INODE64', '_fstat$INODE64', '_readdir$INODE64', '_opendir$INODE64']) if (!r.imports.includes(f)) return `no import ${f}`;
      return r.imports.includes('_stat') ? 'an import of _stat (32-bit inodes)' : null;
    },
    'x86_64-macos: axiom test --no-run': () => {
      const t = out('x-tests');
      const r = spawnSync(compiler, ['test', path.join(root, 'std/str.ax'), '--target=x86_64-macos', `--no-run=${t}`], { encoding: 'utf8', cwd: root });
      if (r.status !== 0) return `axiom test --no-run: status ${r.status}: ${r.stdout}${r.stderr}`;
      const e = checkMachO(fs.readFileSync(t), { x86_64: true }).errs;
      if (e.length) return e.join('\n');
      const q = spawnSync(compiler, ['test', path.join(root, 'std/str.ax'), '--target=x86_64-macos'], { encoding: 'utf8', cwd: root });
      return onMac || (q.status !== 0 && /E9001/.test(q.stderr)) ? null : `axiom test: status ${q.status}: ${q.stderr}`;
    },
  }, {
    note: onMac ? '' : 'built, not run: no Mac',
    timed: false,
    slow: true,
  });
}
