// The windows cross-build section of the suite (see run.mjs).
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { checkPDB } from '../pdb.mjs';
import { checkPE, checkPEFile } from '../pe.mjs';

export default async function windowsSection({ root, compiler, tmp, skipPlatform, platformC, section, peLayout }) {
  if (skipPlatform) return;
  const out = (n) => path.join(tmp, `windows-${n}.exe`);
  const env = { ...process.env, AXIOM_CACHE: path.join(tmp, 'windows-cache'), WINEDEBUG: process.env.WINEDEBUG || '-all' };
  const build = (src, n, extra = [], t = 'x86_64-windows') => spawnSync(compiler, ['build', src, `--target=${t}`, '-o', out(n), ...extra],
    { encoding: 'utf8', cwd: root, env: t === 'x86_64-windows' ? env : { ...env, AXIOM_CACHE: path.join(tmp, `windows-cache-${t}`) } });
  const wine = ['wine64', 'wine', '/usr/lib/wine/wine64'].find((w) => spawnSync(w, ['--version'], { encoding: 'utf8' }).status === 0);
  // The headers and tables (pe.mjs; for ARM64 the code and its unwind
  // information too, with the PDB when there is one).
  // No program imports anything of the system's C library (docs/c.md).
  const checkPE = (f, arm64 = false) => {
    const r = checkPEFile(f, { arm64 });
    const crt = r.imports ? r.imports.filter((x) => /^(msvcrt|ucrtbase)\.dll:/i.test(x)) : [];
    if (crt.length) r.errs.push(`imports from the system's C library: ${crt.join(' ')}`);
    return r.errs.length ? r.errs.join('\n') : null;
  };
  // aarch64-windows: built and checked; Wine runs x86-64 programs only, and
  // nothing here has run one on Windows on ARM64 yet
  const onArm64Windows = process.platform === 'win32' && os.arch() === 'arm64';
  const arm = (src, n, extra = []) => {
    const c = build(src, n, extra, 'aarch64-windows');
    if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
    return checkPE(out(n), true);
  };
  const run = (n, args = []) => spawnSync(wine, [out(n), ...args], { encoding: 'utf8', cwd: root, env });
  const xvfb = ['xvfb-run'].find((x) => spawnSync('sh', ['-c', `command -v ${x}`]).status === 0);
  const vulkan = ['/usr/share/vulkan/icd.d', '/etc/vulkan/icd.d'].some((d) => fs.existsSync(d) && fs.readdirSync(d).length > 0);
  // An 8-bit RGBA PNG (what lib/graphics/image/png writes for RGBA images).
  const decodePNG = (d) => {
    let at = 8, width = 0, height = 0;
    const idat = [];
    while (at < d.length) {
      const len = d.readUInt32BE(at), type = d.toString('latin1', at + 4, at + 8);
      if (type === 'IHDR') { width = d.readUInt32BE(at + 8); height = d.readUInt32BE(at + 12); }
      if (type === 'IDAT') idat.push(d.subarray(at + 8, at + 8 + len));
      at += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const data = Buffer.alloc(width * height * 4), stride = width * 4;
    for (let y = 0; y < height; y++) {
      const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      for (let x = 0; x < stride; x++) {
        const a = x >= 4 ? data[y * stride + x - 4] : 0, b = y > 0 ? data[(y - 1) * stride + x] : 0;
        const c = x >= 4 && y > 0 ? data[(y - 1) * stride + x - 4] : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
        data[y * stride + x] = (row[x] + pred) & 255;
      }
    }
    return { width, height, data };
  };
  await section('windows', {
    'thread-locals and output': () => {
      const src = path.join(tmp, 'windows-hello.ax');
      fs.writeFileSync(src, 'import "std/io" as io;\n\nthreadlocal let mut tl: u64 = 41;\n\nexport fn main() i32 {\n' +
        '    tl += 1;\n    io.stdout().println("hello") catch return 1;\n    return @int_cast(i32, tl) - 42;\n}\n');
      const c = build(src, 'hello', ['-O2']);
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const p = checkPE(out('hello'));
      if (p || !wine) return p;
      const r = run('hello');
      return r.status === 0 && r.stdout === 'hello\n' ? null : `status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    'a C program: two translation units, the C library (the compiler\'s, no msvcrt.dll)': () => {
      const [a, b] = platformC('windows');
      const c = build(a, 'c', [b]);
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const p = checkPE(out('c'));
      if (p || !wine) return p;
      const r = run('c', ['x']);
      return r.status === 3 && r.stdout === 'x 42 2.50\r\nbye\r\n' ? null : `status ${r.status}: ${JSON.stringify(r.stdout)}${r.stderr}`;
    },
    // --c-lib=system: the system's C library is the program's (its headers
    // are not here: a directory of declarations stands in for them). Its
    // functions are msvcrt.dll's, by name; main's return ends the program
    // through its exit, which runs the atexit functions and flushes its
    // streams.
    '--c-lib=system: the names msvcrt.dll\'s, main ending through its exit': () => {
      const inc = path.join(tmp, 'windows-sysinc');
      fs.mkdirSync(inc, { recursive: true });
      fs.writeFileSync(path.join(inc, 'stdio.h'), 'int printf(const char *, ...);\nint puts(const char *);\n');
      fs.writeFileSync(path.join(inc, 'stdlib.h'), 'int atexit(void (*)(void));\nint abs(int);\n');
      const src = path.join(tmp, 'windows-syslib.c');
      fs.writeFileSync(src, '#include <stdio.h>\n#include <stdlib.h>\nstatic void bye(void) { printf("bye\\n"); }\n' +
        'int main(void) {\n    atexit(bye);\n    printf("%d\\n", abs(-42));\n    return 3;\n}\n');
      const c = build(src, 'syslib', ['--c-lib=system', `--c-system-include=${inc}`, '--c-long=32']);
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const r0 = checkPEFile(out('syslib'), {});
      if (r0.errs.length) return r0.errs.join('\n');
      for (const f of ['printf', 'atexit', 'abs', 'exit']) if (!r0.imports.includes(`msvcrt.dll:${f}`)) return `no import msvcrt.dll:${f}: ${r0.imports.join(' ')}`;
      if (!wine) return null;
      const r = run('syslib');
      return r.status === 3 && r.stdout.replace(/\r/g, '') === '42\nbye\n' ? null : `status ${r.status}: ${JSON.stringify(r.stdout)}${r.stderr}`;
    },
    // The function table (.pdata): entries sorted, apart, each in .text with
    // its unwind information, not overlapping the TLS directory; under Wine a
    // stack walk from a C function through its callers, our start-up and the
    // system's code (windows/walk.c).
    'the function table and a stack walk': () => {
      for (const o of ['-O0', '-O1', '-O2']) {
        const c = build(path.join(root, 'cmd/axiom/internal/tests/windows/walk.c'), `walk${o}`, [o, '--pdb=off']);
        if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
        const b = fs.readFileSync(out(`walk${o}`));
        const { off, dir } = peLayout(b);
        const ex = dir(3), tls = dir(9);
        if (!ex.size) return `${o}: no function table`;
        if (tls.size && tls.rva < ex.rva + ex.size && ex.rva < tls.rva + tls.size) return `${o}: the TLS directory overlaps the function table`;
        let prev = 0;
        for (let e = off(ex.rva); e < off(ex.rva) + ex.size; e += 12) {
          const s0 = b.readUInt32LE(e), e0 = b.readUInt32LE(e + 4), u = b.readUInt32LE(e + 8);
          if (!(s0 >= prev && e0 > s0)) return `${o}: function table entry [0x${s0.toString(16)}, 0x${e0.toString(16)}) out of order`;
          // (version 1; no flags but UNW_FLAG_CHAININFO: the code after a sibling call's jump)
          if ((b[off(u)] & 7) !== 1 || (b[off(u)] >> 3) & ~4) return `${o}: unwind information ${b[off(u)]} (version, flags) at 0x${s0.toString(16)}`;
          prev = e0;
        }
        if (!wine) continue;
        const r = run(`walk${o}`);
        const m = /leaf (?:0x)?([0-9A-F]+) main (?:0x)?([0-9A-F]+) die (?:0x)?([0-9A-F]+)/i.exec(r.stdout);
        if (!m) return `${o}: status ${r.status}: ${r.stdout}${r.stderr}`;
        const [leaf, main] = [parseInt(m[1], 16), parseInt(m[2], 16)];
        const fr = [...r.stdout.matchAll(/frame (?:0x)?([0-9A-F]+)/gi)].map((x) => parseInt(x[1], 16)).filter((a) => a !== 0);
        const li = fr.findIndex((a) => a > leaf && a < main), mi = fr.findIndex((a) => a > main && a < main + 0x400);
        // (at -O2 leaf and main are inlined into the start-up's call of main)
        if (o !== '-O2' && (li < 0 || mi !== li + 1)) return `${o}: the walk does not go from leaf to main:\n${r.stdout}`;
        if (!fr.some((a) => a >= 0x200000000)) return `${o}: the walk does not reach the system's code:\n${r.stdout}`;
        if (new Set(fr).size !== fr.length) return `${o}: the walk repeats a frame:\n${r.stdout}`;
      }
      return null;
    },
    'debug symbols (a PDB)': () => {
      const c = build(path.join(root, 'examples/pi/pi.ax'), 'pdb', ['-O2']);
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const exe = fs.readFileSync(out('pdb'));
      const pdbFile = out('pdb').replace(/\.exe$/, '.pdb');
      if (!fs.existsSync(pdbFile)) return 'no PDB';
      // the executable's debug directory: a CodeView (RSDS) entry naming the PDB
      const pe = exe.readUInt32LE(0x3c), opt = pe + 24, nsec = exe.readUInt16LE(pe + 6);
      const dirRva = exe.readUInt32LE(opt + 112 + 6 * 8);
      const fileOf = (rva) => {
        for (let k = 0; k < nsec; k++) {
          const s = opt + 240 + 40 * k, va = exe.readUInt32LE(s + 12), raw = exe.readUInt32LE(s + 20);
          if (rva >= va && rva < va + exe.readUInt32LE(s + 8)) return raw + rva - va;
        }
        return -1;
      };
      const dir = fileOf(dirRva);
      if (dir < 0 || exe.readUInt32LE(dir + 12) !== 2) return 'no CodeView debug directory';
      const rsds = exe.readUInt32LE(dir + 24);
      if (exe.toString('latin1', rsds, rsds + 4) !== 'RSDS') return 'no RSDS record';
      const guid = exe.subarray(rsds + 4, rsds + 20);
      const name = exe.toString('utf8', rsds + 24, exe.indexOf(0, rsds + 24));
      if (!/pdb\.pdb$/.test(name)) return `the record names ${name}`;
      // the PDB: an MSF whose info stream (1) has the same GUID and age
      const p = fs.readFileSync(pdbFile);
      if (p.toString('latin1', 0, 24) !== 'Microsoft C/C++ MSF 7.00') return 'not an MSF file';
      const bs = p.readUInt32LE(32), dirBlock = p.readUInt32LE(p.readUInt32LE(52) * bs);
      const d = dirBlock * bs, nstreams = p.readUInt32LE(d);
      let at = d + 4 + nstreams * 4;
      for (let s = 0; s < 1; s++) at += 4 * Math.ceil(p.readUInt32LE(d + 4 + s * 4) / bs);
      const info = p.readUInt32LE(at) * bs;
      if (p.readUInt32LE(info) !== 20000404) return 'bad info stream';
      if (!p.subarray(info + 12, info + 28).equals(guid)) return 'the GUIDs differ';
      if (p.readUInt32LE(info + 8) !== exe.readUInt32LE(rsds + 20)) return 'the ages differ';
      // its structure (pdb.mjs); the functions' names are in it (the
      // publics), and their files (/names)
      const pr = checkPDB(p);
      if (pr.errs.length) return pr.errs.slice(0, 20).join('\n');
      const text = p.toString('latin1');
      return text.includes('examples/pi/pi.pi_digits') && /examples[\\/]pi[\\/]pi\.ax/.test(text) ? null : 'names or files missing';
    },
    // -g: the program database's types and variables (codeview.ax), its
    // structure checked (pdb.mjs); under Wine, windows/symbols.c (with an
    // Axiom function, windows/symbols.ax) reads it
    // back through the system's symbol handler and compares the values of
    // its variables where it says they are (at -O0 all of them, at -O2 each
    // one it locates) with those the program holds.
    'debug symbols: types and variables (windows/symbols.c)': () => {
      for (const o of ['-O0', '-O2']) {
        const n = `symbols${o}`;
        const c = build(path.join(root, 'cmd/axiom/internal/tests/windows/symbols.c'), n,
          [path.join(root, 'cmd/axiom/internal/tests/windows/symbols.ax'), o, '-g']);
        if (c.status !== 0) return `${o}: build failed:\n${c.stdout}${c.stderr}`;
        const p = checkPE(out(n));
        if (p) return `${o}: ${p}`;
        const pr = checkPDB(fs.readFileSync(out(n).replace(/\.exe$/, '.pdb')));
        if (pr.errs.length) return `${o}: ${pr.errs.slice(0, 20).join('\n')}`;
        if (!wine) continue;
        const r = run(n, o === '-O0' ? [] : ['optimized']);
        if (r.status !== 0 || !/^ok \d+ checks, [1-9]\d* values\r?\n$/.test(r.stdout)) return `${o}: status ${r.status}: ${r.stdout}${r.stderr}`;
      }
      return null;
    },
    'pi to 2000 places': () => {
      const c = build(path.join(root, 'examples/pi/pi.ax'), 'pi', ['-O2']);
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const p = checkPE(out('pi'));
      if (p || !wine) return p;
      const r = run('pi', ['-p', '-n', '100', path.join(tmp, 'windows-pi.pdf')]);
      const want = '3.1415926535897932384626433832795028841971693993751058209749445923078164062862089986280348253421170679';
      if (r.status !== 0 || !r.stdout.startsWith(want)) return `status ${r.status}: ${r.stdout}${r.stderr}`;
      return fs.readFileSync(path.join(tmp, 'windows-pi.pdf')).subarray(0, 5).toString() === '%PDF-' ? null : 'no PDF';
    },
    'Direct3D 11 and Direct2D': () => {
      const c = build(path.join(root, 'examples/directx/directx.ax'), 'directx', ['-O2']);
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const p = checkPE(out('directx'));
      if (p || !wine || !xvfb) return p;
      // one frame offscreen (Wine draws with OpenGL, so it needs a display)
      const png = path.join(tmp, 'windows-triangle.png');
      const r = spawnSync(xvfb, ['-a', wine, out('directx'), '--png', png], { encoding: 'utf8', cwd: root, env });
      if (r.status !== 0 || !fs.existsSync(png)) return `status ${r.status}: ${r.stdout}${r.stderr}`;
      const img = decodePNG(fs.readFileSync(png));
      const px = (x, y) => Array.from(img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3));
      const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 3);
      const top = (a, k) => a[k] > 150 && a.every((v, i) => i === k || v < 100);
      if (!near(px(5, 5), [20, 20, 31])) return `background ${px(5, 5)}`;
      if (!top(px(128, 40), 0) || !top(px(52, 172), 2) || !top(px(204, 172), 1)) {
        return `corners ${px(128, 40)} ${px(52, 172)} ${px(204, 172)}`;
      }
      // the Direct2D caption: a dark box along the bottom with white text
      if (!px(12, 240).every((v) => v < 20)) return `caption box ${px(12, 240)}`;
      let white = 0;
      for (let y = 226; y < 246; y++) for (let x = 20; x < 236; x++) if (px(x, y).every((v) => v > 200)) white++;
      return white > 40 ? null : `caption text: ${white} white pixels`;
    },
    'Direct3D 12, XInput and XAudio2': () => {
      const c = build(path.join(root, 'examples/game/game.ax'), 'game', ['-O2']);
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const p = checkPE(out('game'));
      // under Wine, Direct3D 12 is vkd3d over Vulkan (Mesa's lavapipe will do)
      if (p || !wine || !xvfb || !vulkan) return p;
      const png = path.join(tmp, 'windows-game.png');
      const r = spawnSync(xvfb, ['-a', wine, out('game'), '--png', png], { encoding: 'utf8', cwd: root, env });
      if (r.status !== 0 || !fs.existsSync(png)) return `status ${r.status}: ${r.stdout}${r.stderr}`;
      const img = decodePNG(fs.readFileSync(png));
      const px = (x, y) => Array.from(img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));
      const [bg, ship, orb] = [px(0, 0), px(128, 128), px(128, 51)];
      if (!(bg[0] < 30 && bg[1] < 30 && bg[2] < 40 && bg[3] === 255)) return `background ${bg}`;
      if (!(ship[0] < 100 && ship[1] > 140 && ship[2] > 150)) return `ship ${ship}`;
      if (!(orb[0] > 200 && orb[1] > 150 && orb[2] < 120)) return `orb ${orb}`;
      // the GPU, controllers (none here) and sound (a chime that plays, when
      // there is an audio device)
      const k = spawnSync(xvfb, ['-a', wine, out('game'), '--check'], { encoding: 'utf8', cwd: root, env });
      if (k.status !== 0 || !/^direct3d 12: ok\ncontrollers: 0\naudio: (ok|none)\n/.test(k.stdout)) {
        return `check: status ${k.status}: ${k.stdout}${k.stderr}`;
      }
      // playing by itself in a window
      const w = spawnSync(xvfb, ['-a', wine, out('game'), '--frames', '120', '--autopilot'],
        { encoding: 'utf8', cwd: root, env, timeout: 120000 });
      return w.status === 0 && /^120 frames, \d+ orbs\n/.test(w.stdout) ? null : `window: status ${w.status}: ${w.stdout}${w.stderr}`;
    },
    'Direct3D: textures, depth, compute, Direct2D on 12, DXIL (cmd/axiom/internal/tests/windows)': () => {
      const files = ['cmd/axiom/internal/tests/windows/d3d11.ax', 'cmd/axiom/internal/tests/windows/d3d12.ax'];
      for (const f of files) {
        const c = spawnSync(compiler, ['check', f, '--target=x86_64-windows'], { encoding: 'utf8', cwd: root, env });
        if (c.status !== 0) return `${f}: check failed:\n${c.stdout}${c.stderr}`;
      }
      // On Windows they run on the GPU. Under Wine only Direct3D 11's do:
      // Direct3D 12's draw with Direct2D through D3D11On12, which Wine lacks.
      const onWindows = process.platform === 'win32';
      const runs = onWindows ? files : wine && xvfb ? files.slice(0, 1) : [];
      for (const f of runs) {
        const args = ['test', f, '--target=x86_64-windows'];
        const r = onWindows ? spawnSync(compiler, args, { encoding: 'utf8', cwd: root, env })
          : spawnSync(xvfb, ['-a', compiler, ...args], { encoding: 'utf8', cwd: root, env });
        if (r.status !== 0) return `${f}: status ${r.status}: ${r.stdout}${r.stderr}`;
      }
      return null;
    },
    'aarch64-windows: thread-locals and output': () => {
      const src = path.join(tmp, 'windows-hello.ax');
      fs.writeFileSync(src, 'import "std/io" as io;\n\nthreadlocal let mut tl: u64 = 41;\n\nexport fn main() i32 {\n' +
        '    tl += 1;\n    io.stdout().println("hello") catch return 1;\n    return @int_cast(i32, tl) - 42;\n}\n');
      const p = arm(src, 'a-hello', ['-O2']);
      if (p || !onArm64Windows) return p;
      const r = spawnSync(out('a-hello'), [], { encoding: 'utf8' });
      return r.status === 0 && r.stdout === 'hello\n' ? null : `status ${r.status}: ${r.stdout}${r.stderr}`;
    },
    'aarch64-windows: file-scope asm with .seh_ directives (its unwind record, checked against its code)': () => {
      const src = path.join(tmp, 'windows-a-seh.c');
      fs.writeFileSync(src, '__asm__(".text\\n.p2align 2\\n.globl sa\\nsa:\\n.seh_proc sa\\n"\n' +
        '  "stp x29, x30, [sp, #-16]!\\n.seh_save_fplr_x 16\\nmov x29, sp\\n.seh_set_fp\\nsub sp, sp, #32\\n.seh_stackalloc 32\\n"\n' +
        '  "stp x19, x20, [sp, #16]\\n.seh_save_regp x19, 16\\nstr d8, [sp, #8]\\n.seh_save_freg d8, 8\\n.seh_endprologue\\n"\n' +
        '  "blr x0\\n.seh_startepilogue\\nldr d8, [sp, #8]\\n.seh_save_freg d8, 8\\nldp x19, x20, [sp, #16]\\n.seh_save_regp x19, 16\\n"\n' +
        '  "add sp, sp, #32\\n.seh_stackalloc 32\\nmov sp, x29\\n.seh_set_fp\\nldp x29, x30, [sp], #16\\n.seh_save_fplr_x 16\\n.seh_endepilogue\\nret\\n.seh_endproc\\n.size sa, .-sa\\n");\n' +
        'void sa(void (*)(void));\nstatic void cb(void) {}\nint main(void) { sa(cb); return 0; }\n');
      return arm(src, 'a-seh', ['--c-std=gnu17']);
    },
    'aarch64-windows: examples, at -O0, -O1 and -O2': () => {
      for (const e of ['wordcount', 'http_server', 'texmath', 'pi']) {
        for (const o of ['-O0', '-O1', '-O2']) {
          const p = arm(path.join(root, `examples/${e}/${e}.ax`), `a-${e}${o}`, [o]);
          if (p) return `${e} ${o}: ${p}`;
        }
      }
      return null;
    },
    'aarch64-windows: a C program: two translation units, the C library (the compiler\'s, no msvcrt.dll)': () => {
      const [a, b] = platformC('windows-a');
      const p = arm(a, 'a-c', [b]);
      if (p || !onArm64Windows) return p;
      const r = spawnSync(out('a-c'), ['x'], { encoding: 'utf8' });
      return r.status === 3 && r.stdout === 'x 42 2.50\r\nbye\r\n' ? null : `status ${r.status}: ${JSON.stringify(r.stdout)}${r.stderr}`;
    },
    'aarch64-windows: the compiler': () => arm(path.join(root, 'cmd/axiom/src/main.ax'), 'a-axiom', ['-O2', '--allow-unmarked']),
    'aarch64-windows: axiom test --no-run': () => {
      const t = out('a-tests');
      const r = spawnSync(compiler, ['test', path.join(root, 'std/str.ax'), '--target=aarch64-windows', `--no-run=${t}`], { encoding: 'utf8', cwd: root });
      if (r.status !== 0) return `axiom test --no-run: status ${r.status}: ${r.stdout}${r.stderr}`;
      const p = checkPE(t, true);
      if (p) return p;
      const q = spawnSync(compiler, ['test', path.join(root, 'std/str.ax'), '--target=aarch64-windows'], { encoding: 'utf8', cwd: root });
      return onArm64Windows || (q.status !== 0 && /E9001/.test(q.stderr)) ? null : `axiom test: status ${q.status}: ${q.stderr}`;
    },
    'the compiler': () => {
      const c = build(path.join(root, 'cmd/axiom/src/main.ax'), 'axiom', ['-O1', '--allow-unmarked']);
      if (c.status !== 0) return `build failed:\n${c.stdout}${c.stderr}`;
      const p = checkPE(out('axiom'));
      if (p || !wine) return p;
      // it builds a program that runs
      const b = run('axiom', ['build', 'examples/wordcount/wordcount.ax', '--std=std', '--target=x86_64-windows', '-o', out('wc')]);
      if (b.status !== 0) return `the Windows compiler failed: ${b.stdout}${b.stderr}`;
      const r = run('wc', ['README.md']);
      return r.status === 0 ? null : `wordcount: status ${r.status}: ${r.stdout}${r.stderr}`;
    },
  }, {
    note: wine ? '' : 'built, not run: no Wine',
    timed: false,
    slow: true,
  });
}
