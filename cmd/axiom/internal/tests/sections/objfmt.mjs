// The objfmt section of the suite (see run.mjs).
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { spawnAsync } from '../harness.mjs';
import { checkMachO } from '../macho.mjs';
import { checkPEFile } from '../pe.mjs';

export default async function objfmtSection({ root, compiler, tmp, skipPlatform, native, buildOnly, compileTimeout, runTimeout, extraFlags, section }) {
  if (skipPlatform || native) return;
  const objfmtDir = path.join(root, 'cmd/axiom/internal/tests/c/objfmt');
  const objfmtDirs = fs.existsSync(objfmtDir) ? fs.readdirSync(objfmtDir).filter((n) => fs.statSync(path.join(objfmtDir, n)).isDirectory()).sort().map((n) => path.join(objfmtDir, n)) : [];
  const llvmTool = (n) => [n, `${n}-18`, `/usr/lib/llvm-18/bin/${n}`, `/opt/homebrew/opt/llvm@18/bin/${n}`,
    `/opt/homebrew/opt/llvm/bin/${n}`, `/usr/local/opt/llvm@18/bin/${n}`, `/usr/local/opt/llvm/bin/${n}`]
    .find((x) => spawnSync('sh', ['-c', `command -v ${x}`]).status === 0);
  const clang = llvmTool('clang'), ld64 = llvmTool('ld64.lld'), lldLink = llvmTool('lld-link'), llvmAr = llvmTool('llvm-ar');
  const readobj = llvmTool('llvm-readobj'), dlltool = llvmTool('llvm-dlltool');
  const macSdk = process.platform === 'darwin' ? [process.env.SDKROOT, '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk',
    '/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk']
    .find((d) => d && fs.existsSync(path.join(d, 'usr/lib/libSystem.tbd'))) : null;
  const wine = ['wine64', 'wine', '/usr/lib/wine/wine64'].find((w) => spawnSync(w, ['--version'], { encoding: 'utf8' }).status === 0);
  const wineDlls = ['/usr/lib/x86_64-linux-gnu/wine/x86_64-windows', '/usr/lib/wine/x86_64-windows', '/usr/lib64/wine/x86_64-windows'].find((d) => fs.existsSync(path.join(d, 'kernel32.dll')));
  const triples = { 'x86_64-windows': 'x86_64-pc-windows-msvc', 'aarch64-windows': 'aarch64-pc-windows-msvc', 'x86_64-macos': 'x86_64-apple-macos11', 'aarch64-macos': 'arm64-apple-macos11' };
  const objfmtTest = async (dir, t) => {
    if (!clang || !llvmAr || !readobj) return { skip: true, reason: 'no clang, llvm-ar or llvm-readobj' };
    const src = fs.readFileSync(path.join(dir, 'main.c'), 'utf8');
    const dv = (name) => [...src.matchAll(new RegExp(`(?:// |/\\* )${name}: ?(.*?)(?: \\*/)?$`, 'gm'))].map((m) => m[1]);
    const words = (name) => dv(name).flatMap((x) => x.trim().split(/\s+/)).filter((x) => x);
    const targets = words('targets');
    if (targets.length && !targets.includes(t)) return { skip: true, reason: `not for ${t}` };
    const win = t.endsWith('windows');
    const names = fs.readdirSync(dir).sort();
    const pick = (re) => names.filter((n) => re.test(n)).map((n) => path.join(dir, n));
    if (pick(/^dylib_.*\.c$/).length && !ld64) return { skip: true, reason: 'no ld64.lld' };
    if ((dv('dlltool').length || dv('cc-imports').length) && !dlltool) return { skip: true, reason: 'no llvm-dlltool' };
    if (words('wine-dlls').length && !wineDlls) return { skip: true, reason: 'no Wine DLLs' };
    const work = path.join(tmp, `objfmt-${path.basename(dir)}-${t}`);
    fs.mkdirSync(work, { recursive: true });
    const run = async (cmd, args, what) => {
      const r = await spawnAsync(cmd, args, { encoding: 'utf8', timeout: compileTimeout, cwd: work });
      return r.status === 0 ? null : `${what} failed:\n${r.stdout}${r.stderr}`;
    };
    const target = `--target=${t}`, triple = `--target=${triples[t]}`, ext = win ? '.obj' : '.o';
    const ccObj = async (f, more = []) => {
      const o = path.join(work, path.basename(f).replace(/\.\w+$/, '') + ext);
      const p = await run(clang, [triple, '-O2', ...more, '-c', f, '-o', o], `clang ${path.basename(f)}`);
      return p ? { p } : { o };
    };
    const inputs = [];
    for (const f of pick(/^sys_.*\.(c|cpp)$/)) {
      const r = await ccObj(f, words('sys-flags'));
      if (r.p) return r.p;
      inputs.push(r.o);
    }
    const libFlags = [`-L${work}`];
    const arch = pick(/^arch_.*\.c$/);
    if (arch.length) {
      const aos = [];
      for (const f of arch) {
        const r = await ccObj(f);
        if (r.p) return r.p;
        aos.push(r.o);
      }
      const lib = path.join(work, win ? 'arch.lib' : 'libarch.a');
      fs.rmSync(lib, { force: true });
      const p = await run(llvmAr, ['rcs', ...(win ? [] : ['--format=darwin']), lib, ...aos], 'llvm-ar');
      if (p) return p;
      libFlags.push('-larch');
    }
    const dyl = pick(/^dylib_.*\.c$/);
    if (dyl.length && !win) {
      const dos = [];
      for (const f of dyl) {
        const r = await ccObj(f);
        if (r.p) return r.p;
        dos.push(r.o);
      }
      const p = await run(ld64, ['-arch', t.startsWith('x86_64') ? 'x86_64' : 'arm64', '-platform_version', 'macos', '11.0', '11.0', '-dylib',
        '-install_name', '@rpath/libdy.dylib', '-undefined', 'dynamic_lookup', '-o', path.join(work, 'libdy.dylib'), ...dos], 'ld64.lld -dylib');
      if (p) return p;
      if (process.platform === 'darwin') spawnSync('codesign', ['-s', '-', '-f', path.join(work, 'libdy.dylib')]);
      libFlags.push('-ldy');
    }
    if (win) {
      for (const d of dv('dlltool')) {
        const [dll, ...fns] = d.trim().split(/\s+/);
        const def = path.join(work, `${dll}.def`);
        fs.writeFileSync(def, `LIBRARY ${dll}.dll\nEXPORTS\n${fns.join('\n')}\n`);
        const lib = path.join(work, `imp_${dll}.lib`);
        const p = await run(dlltool, ['-m', t.startsWith('x86_64') ? 'i386:x86-64' : 'arm64', '-d', def, '-l', lib], 'llvm-dlltool');
        if (p) return p;
        inputs.push(lib);
      }
      const wd = words('wine-dlls');
      if (wd.length) libFlags.push(`-L${wineDlls}`, ...wd.map((x) => `-l${x}`));
    }
    const oursFlags = words('ours-flags');
    const ours = [];
    for (const f of pick(/^ours_.*\.c$/)) {
      const o = path.join(work, path.basename(f, '.c') + ext);
      const p = await run(compiler, ['build', f, '--emit=obj', target, ...oursFlags, '-o', o], `compiling ${path.basename(f)} (--emit=obj)`);
      if (p) return p;
      const r = spawnSync(readobj, ['--all', o], { encoding: 'utf8' });
      if (r.status !== 0 || /warning|error/i.test(r.stderr)) return `llvm-readobj on ${path.basename(o)}:\n${r.stderr}`;
      ours.push(o);
    }
    const ourlib = pick(/^ourlib_.*\.c$/);
    const ourlibPath = path.join(work, win ? 'ours.lib' : 'libours.a');
    if (ourlib.length) {
      const p = await run(compiler, ['build', ...ourlib, '--emit=lib', target, ...oursFlags, '-o', ourlibPath], 'compiling the ourlib_ files (--emit=lib)');
      if (p) return p;
      libFlags.push('-lours');
    }
    const oursso = pick(/^oursso_.*\.c$/);
    if (oursso.length) {
      const so = path.join(work, win ? 'oursso.dll' : 'liboursso.dylib');
      const p = await run(compiler, ['build', ...oursso, '--emit=shared', '--c-freestanding', target, ...oursFlags, '-o', so], 'compiling the oursso_ files (--emit=shared)');
      if (p) return p;
      if (win) {
        const r = checkPEFile(so, { arm64: t.startsWith('aarch64') });
        if (r.errs.length) return `the DLL: ${r.errs.join('\n')}`;
        inputs.push(so);
      } else {
        const r = spawnSync(llvmTool('llvm-objdump'), ['--macho', '--all-headers', '--bind', '--rebase', '--exports-trie', so], { encoding: 'utf8' });
        if (r.status !== 0 || /error|warning/i.test(r.stderr)) return `llvm-objdump on the dynamic library:\n${r.stderr}`;
        libFlags.push('-loursso');
      }
    }
    const others = names.filter((n) => n !== 'main.c' && /\.c$/.test(n) && !/^(sys|arch|dylib|ours|ourlib|oursso|cc)_/.test(n)).map((n) => path.join(dir, n));
    const out = path.join(work, win ? 'prog.exe' : 'prog');
    const c = await spawnAsync(compiler, ['build', path.join(dir, 'main.c'), ...others, ...inputs, ...ours, ...libFlags, '-o', out, target,
      ...words('flags').map((x) => x.startsWith('--link=') ? `--link=${path.resolve(dir, x.slice(7))}` : x), ...extraFlags.filter((a) => !a.startsWith('--units='))], { encoding: 'utf8', timeout: compileTimeout });
    if (c.status !== 0) return `compilation failed:\n${c.stdout}${c.stderr}`;
    const want = dv('expect').join('\n'), status = dv('expect-status').length ? Number(dv('expect-status')[0]) : 0;
    const checkOut = (f) => {
      const d = fs.readFileSync(f);
      const foreign = pick(/^(sys|arch)_.*\.c$/).length > 0;
      const r = win ? checkPEFile(f, { arm64: t.startsWith('aarch64'), foreign }) : checkMachO(d, { x86_64: t.startsWith('x86_64'), platformTLS: words('flags').includes('--macos-tls=platform') });
      return r.errs.length ? r.errs.join('\n') : null;
    };
    const bad = checkOut(out);
    if (bad) return bad;
    for (const n of win ? [] : dv('expect-dylib')) {
      if (!fs.readFileSync(out).includes(Buffer.from(n.trim() + '\0'))) return `the program does not load ${n.trim()}`;
    }
    const wenv = { ...process.env, WINEDEBUG: process.env.WINEDEBUG || '-all' };
    const menv = { ...process.env, DYLD_LIBRARY_PATH: work };
    const runs = t === 'x86_64-windows' && wine && !buildOnly;
    const runsMac = process.platform === 'darwin' && !buildOnly && ((t === 'aarch64-macos' && process.arch === 'arm64') || (t === 'x86_64-macos' && process.arch === 'x64'));
    if (runs || runsMac) {
      const r = runs ? await spawnAsync(wine, [out], { encoding: 'utf8', timeout: runTimeout, env: wenv, cwd: work })
        : await spawnAsync(out, [], { encoding: 'utf8', timeout: runTimeout, env: menv, cwd: work });
      const got = r.stdout.split('\n').map((l) => l.replace(/\r$/, ''));
      if (got[got.length - 1] === '') got.pop();
      if (r.status !== status) return { problem: `exit status ${r.status} (${r.signal || 'no signal'}), expected ${status}; output:\n${got.join('\n')}`, stderr: r.stderr };
      if (want !== got.join('\n')) return { problem: `output mismatch\n--- expected\n${want}\n--- got\n${got.join('\n')}`, stderr: r.stderr };
    }
    // this compiler's objects, linked by the system's linker
    const ccMain = path.join(dir, 'cc_main.c');
    if (fs.existsSync(ccMain) && (win ? lldLink : ld64)) {
      const r = await ccObj(ccMain);
      if (r.p) return r.p;
      const out2 = path.join(work, win ? 'cc-prog.exe' : 'cc-prog');
      if (win) {
        const def = path.join(work, 'msvcrt.def'), imp = path.join(work, 'msvcrt-imp.lib');
        fs.writeFileSync(def, `LIBRARY msvcrt.dll\nEXPORTS\n${words('cc-imports').join('\n')}\n`);
        let p = await run(dlltool, ['-m', t.startsWith('x86_64') ? 'i386:x86-64' : 'arm64', '-d', def, '-l', imp], 'llvm-dlltool');
        if (p) return p;
        p = await run(lldLink, ['/nologo', '/entry:main', '/subsystem:console', `/out:${out2}`, r.o, ...ours, ...(ourlib.length ? [ourlibPath] : []), imp], 'lld-link');
        if (p) return p;
        if (runs) {
          const x = await spawnAsync(wine, [out2], { encoding: 'utf8', timeout: runTimeout, env: wenv, cwd: work });
          const got = x.stdout.split('\n').map((l) => l.replace(/\r$/, ''));
          if (got[got.length - 1] === '') got.pop();
          const want2 = dv('cc-expect').join('\n');
          if (x.status !== 0 || want2 !== got.join('\n')) return { problem: `the system linker's program: exit status ${x.status}\n--- expected\n${want2}\n--- got\n${got.join('\n')}`, stderr: x.stderr };
        }
      } else {
        const sysLibs = macSdk ? ['-syslibroot', macSdk, '-lSystem'] : ['-undefined', 'dynamic_lookup'];
        const p = await run(ld64, ['-arch', t.startsWith('x86_64') ? 'x86_64' : 'arm64', '-platform_version', 'macos', '11.0', '11.0', ...sysLibs,
          '-o', out2, r.o, ...ours, ...(ourlib.length ? [ourlibPath] : [])], 'ld64.lld');
        if (p) return p;
        if (runsMac) {
          spawnSync('codesign', ['-s', '-', '-f', out2]);
          const x = await spawnAsync(out2, [], { encoding: 'utf8', timeout: runTimeout, env: menv, cwd: work });
          const got = x.stdout.split('\n').map((l) => l.replace(/\r$/, ''));
          if (got[got.length - 1] === '') got.pop();
          const want2 = dv('cc-expect').join('\n');
          if (x.status !== 0 || want2 !== got.join('\n')) return { problem: `the system linker's program: exit status ${x.status} (${x.signal || 'no signal'})\n--- expected\n${want2}\n--- got\n${got.join('\n')}`, stderr: x.stderr };
        }
      }
    }
    return null;
  };
  const cases = {};
  for (const d of objfmtDirs) {
    for (const t of Object.keys(triples)) cases[`${path.relative(root, d)} [objfmt ${t}]`] = () => objfmtTest(d, t);
  }
  await section('objfmt', cases, { parallel: true, slow: true });
}
