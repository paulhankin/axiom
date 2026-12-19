// The debug information section of the suite (see run.mjs).
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnAsync } from '../harness.mjs';
import { checkMachO } from '../macho.mjs';
import { checkPDB } from '../pdb.mjs';
import { checkPEFile } from '../pe.mjs';
import { loadImage, checkDebug, checkEhFrame, readEhFrame, addrsOfLine, subprogramAt, checkVars, checkAxVars, checkAxWide, checkMacros, checkWasmLocals, readDwarf, frameAt, locList, evalComputed, evalTyped } from '../dwarf.mjs';

export default async function debugSection({ root, compiler, tmp, skipPlatform, compileTimeout, section }) {
  if (skipPlatform) return;
  const ddir = path.join(root, 'cmd/axiom/internal/tests/debug');
  const markLine = (src, mark) => fs.readFileSync(src, 'utf8').split('\n').findIndex((l) => l.includes(`line: ${mark}`)) + 1;
  // the bytes a loader maps of an ELF executable (up to its last PT_LOAD's file end)
  const loaded = (d) => {
    const phoff = Number(d.readBigUInt64LE(32)), phnum = d.readUInt16LE(56);
    let end = 0;
    for (let k = 0; k < phnum; k++) {
      const h = phoff + 56 * k;
      if (d.readUInt32LE(h) === 1) end = Math.max(end, Number(d.readBigUInt64LE(h + 8) + d.readBigUInt64LE(h + 32)));
    }
    const b = Buffer.from(d.subarray(0, end));
    b.fill(0, 40, 48);  // (e_shoff, e_shnum, e_shstrndx: the section headers come after it)
    b.fill(0, 60, 64);
    return b;
  };
  // a WebAssembly module without its .debug_* custom sections
  const wasmCode = (d) => {
    const out = [d.subarray(0, 8)];
    let p = 8;
    const uleb = () => { let r = 0, s = 0, b; do { b = d[p++]; r += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80); return r; };
    while (p < d.length) {
      const at = p, id = d[p++], size = uleb(), end = p + size;
      let keep = true;
      if (id === 0) { const n = uleb(); keep = !d.subarray(p, p + n).toString().startsWith('.debug_'); }
      if (keep) out.push(d.subarray(at, end));
      p = end;
    }
    return Buffer.concat(out);
  };
  // an ELF object's .text relocations, normalised: offset, type, the
  // symbol's name (a section symbol's: its section's), addend (the symbol
  // tables' order and size differ with the debug sections)
  const objRelocs = (d) => {
    if (isCoff(d)) return coffSecs(d).filter((x) => x.name === '.text').flatMap((x) => x.rels).map((x) => x.replace(/\$L\d+_/, '$L_')).join('\n');
    const shoff = Number(d.readBigUInt64LE(40)), shnum = d.readUInt16LE(60), shstr = d.readUInt16LE(62);
    const sh = (k) => shoff + 64 * k;
    const so = Number(d.readBigUInt64LE(sh(shstr) + 24));
    const secName = (k) => d.toString('latin1', so + d.readUInt32LE(sh(k)), d.indexOf(0, so + d.readUInt32LE(sh(k))));
    let text = -1;
    for (let k = 0; k < shnum; k++) if (secName(k) === '.text') text = k;
    const out = [];
    for (let k = 0; k < shnum; k++) {
      if (d.readUInt32LE(sh(k) + 4) !== 4 || d.readUInt32LE(sh(k) + 44) !== text) continue;  // (SHT_RELA of .text)
      const symtab = d.readUInt32LE(sh(k) + 40), st = Number(d.readBigUInt64LE(sh(symtab) + 24));
      const strtab = Number(d.readBigUInt64LE(sh(d.readUInt32LE(sh(symtab) + 40)) + 24));
      const at = Number(d.readBigUInt64LE(sh(k) + 24)), n = Number(d.readBigUInt64LE(sh(k) + 32)) / 24;
      for (let j = 0; j < n; j++) {
        const r = at + 24 * j, info = d.readBigUInt64LE(r + 8), si = Number(info >> 32n), y = st + 24 * si;
        const nm = d.readUInt32LE(y), name = nm ? d.toString('latin1', strtab + nm, d.indexOf(0, strtab + nm)) : `[${secName(d.readUInt16LE(y + 6))}]`;
        out.push(`${d.readBigUInt64LE(r)} ${info & 0xffffffffn} ${name} ${d.readBigInt64LE(r + 16)}`);
      }
    }
    return out.join('\n');
  };
  // a COFF object's sections: name, raw data, relocations (offset, type, symbol name)
  const isCoff = (d) => [0x8664, 0xaa64].includes(d.readUInt16LE(0)) && d.readUInt16LE(16) === 0;
  const coffSecs = (d) => {
    const nsec = d.readUInt16LE(2), symoff = d.readUInt32LE(8), nsym = d.readUInt32LE(12), strs = symoff + 18 * nsym;
    const nameAt = (o) => d.readUInt32LE(o) === 0 ? d.toString('latin1', strs + d.readUInt32LE(o + 4), d.indexOf(0, strs + d.readUInt32LE(o + 4)))
      : d.toString('latin1', o, o + 8).replace(/\0.*$/, '');
    const out = [];
    for (let k = 0; k < nsec; k++) {
      const h = 20 + 40 * k;
      let name = d.toString('latin1', h, h + 8).replace(/\0.*$/, '');
      if (name.startsWith('/')) name = d.toString('latin1', strs + Number(name.slice(1)), d.indexOf(0, strs + Number(name.slice(1))));
      const raw = d.subarray(d.readUInt32LE(h + 20), d.readUInt32LE(h + 20) + d.readUInt32LE(h + 16));
      const rels = [];
      for (let j = 0; j < d.readUInt16LE(h + 32); j++) {
        const r = d.readUInt32LE(h + 24) + 10 * j;
        rels.push(`${d.readUInt32LE(r)} ${d.readUInt16LE(r + 8)} ${nameAt(symoff + 18 * d.readUInt32LE(r + 4))}`);
      }
      out.push({ name, raw, rels });
    }
    return out;
  };
  // an ELF (or COFF) object's .text
  const objText = (d) => {
    if (isCoff(d)) return Buffer.concat(coffSecs(d).filter((x) => x.name === '.text').map((x) => x.raw));
    const shoff = Number(d.readBigUInt64LE(40)), shnum = d.readUInt16LE(60), shstr = d.readUInt16LE(62);
    const so = Number(d.readBigUInt64LE(shoff + 64 * shstr + 24));
    for (let k = 0; k < shnum; k++) {
      const h = shoff + 64 * k;
      if (d.subarray(so + d.readUInt32LE(h), so + d.readUInt32LE(h) + 6).toString() === '.text\0') {
        const o = Number(d.readBigUInt64LE(h + 24));
        return d.subarray(o, o + Number(d.readBigUInt64LE(h + 32)));
      }
    }
    return Buffer.alloc(0);
  };
  // the size of an ELF executable's writable data (.data, .bss: the sizes in
  // its section headers)
  const elfData = (d) => {
    const shoff = Number(d.readBigUInt64LE(40)), shnum = d.readUInt16LE(60), shstr = d.readUInt16LE(62);
    const so = Number(d.readBigUInt64LE(shoff + 64 * shstr + 24));
    let n = 0;
    for (let k = 0; k < shnum; k++) {
      const h = shoff + 64 * k;
      const name = d.toString('latin1', so + d.readUInt32LE(h), d.indexOf(0, so + d.readUInt32LE(h)));
      if (name === '.data' || name === '.bss') n += Number(d.readBigUInt64LE(h + 32));
    }
    return n;
  };
  // the size of a Mach-O executable's __TEXT,__text section
  const machoText = (d) => {
    const ncmds = d.readUInt32LE(16);
    for (let k = 0, at = 32; k < ncmds; k++) {
      const cmd = d.readUInt32LE(at), size = d.readUInt32LE(at + 4);
      if (cmd === 0x19) {
        const nsect = d.readUInt32LE(at + 64);
        for (let j = 0; j < nsect; j++) {
          const sh = at + 72 + 80 * j;
          if (d.toString('latin1', sh, sh + 16).replace(/\0+$/, '') === '__text') return Number(d.readBigUInt64LE(sh + 40));
        }
      }
      at += size;
    }
    return -1;
  };
  const dcases = {};
  const targets = ['x86_64', 'aarch64', 'aarch64-macos', 'x86_64-macos', 'wasm32', 'wasm64'];
  for (const [lang, file] of [['c', 'frames.c'], ['ax', 'frames.ax'], ['c', 'vars.c'], ['ax', 'vars.ax'], ['ax', 'shared.ax']]) {
    const src = path.join(ddir, file);
    for (const t of targets) {
      for (const lvl of ['-O0', '-O2']) {
        for (const obj of t.endsWith('64') && !t.startsWith('wasm') ? [false, true] : [false]) {
          dcases[`${file} ${t} ${lvl}${obj ? ' object' : ''}`] = async () => {
            const base = path.join(tmp, `debug-${file}-${t}${lvl}${obj ? '-o' : ''}`);
            // (the same name: a Mach-O executable's signature names it)
            const outs = ['g1', 'g2', 'n'].map((k) => { fs.mkdirSync(`${base}-${k}`, { recursive: true }); return path.join(`${base}-${k}`, 'prog'); });
            const env = { ...process.env, AXIOM_CACHE: path.join(tmp, `debug-cache-${t}`) };
            for (const [k, o] of outs.entries()) {
              const r = await spawnAsync(compiler, ['build', src, `--target=${t}`, lvl, ...(k < 2 ? ['-g'] : []),
                ...(obj ? ['--emit=obj'] : []), '-o', o], { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
              if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
            }
            const mac = t.endsWith('macos');
            const dfile = (o) => (mac ? path.join(`${o}.dSYM/Contents/Resources/DWARF`, path.basename(o)) : o);
            const [a, b, n] = outs.map((o, k) => fs.readFileSync(k < 2 ? dfile(o) : o));
            if (!a.equals(b)) return 'two builds differ';
            if (mac && fs.existsSync(`${outs[2]}.dSYM`)) return 'a .dSYM without -g';
            const [ea, en] = [fs.readFileSync(outs[0]), fs.readFileSync(outs[2])];
            // (the instructions are the same: an object's bytes and its
            // relocations (normalised); an executable's code, where the frame
            // table's line rows (ftab.ax) move the data after them and so the
            // addresses its instructions hold, its size)
            const same = mac ? machoText(ea) === machoText(en) : t.startsWith('wasm') ? wasmCode(ea).equals(wasmCode(en))
              : obj ? objText(ea).equals(objText(en)) && objRelocs(ea) === objRelocs(en) && objRelocs(ea).length > 0
              : objText(ea).length === objText(en).length && objText(ea).length > 0;
            void loaded;
            if (!same) return '-g changed the code';
            // (the frame table's line tables are read-only data: ftab.ax)
            if (!obj && !mac && !t.startsWith('wasm') && elfData(ea) !== elfData(en)) {
              return `-g changed the writable data: ${elfData(ea)} bytes, ${elfData(en)} without`;
            }
            if (mac && checkMachO(ea).errs.length) return `the executable: ${checkMachO(ea).errs.join('\n')}`;
            if (!t.startsWith('wasm') && !mac && !obj && n.length === a.length) return 'no debug information';
            const img = loadImage(a);
            const r = checkDebug(img, { cfi: !t.startsWith('wasm') });
            if (r.errs.length) return r.errs.join('\n');
            // (Linux: .eh_frame, with or without -g, an FDE per function with -g's rows)
            if (t === 'x86_64' || t === 'aarch64') {
              for (const [what, im, fdes] of [['-g', img, r.dw.fdes], ['without -g', loadImage(n), null]]) {
                const e = checkEhFrame(im, fdes);
                if (e.errs.length) return `.eh_frame (${what}): ${e.errs.join('\n')}`;
                if (!e.nchecked) return `.eh_frame (${what}): no function checked`;
              }
            }
            // the line tables' MD5 checksums: each a file's on disk (none in a
            // unit with a name of C's #line, frames.c's)
            let summed = 0;
            for (const sq of r.dw.seqs) {
              sq.files.forEach((f, k) => {
                if (sq.sums[k] && fs.existsSync(f)) {
                  summed++;
                  if (!crypto.createHash('md5').update(fs.readFileSync(f)).digest().equals(sq.sums[k])) r.errs.push(`${f}: not its MD5`);
                }
              });
            }
            if (r.errs.length) return r.errs.slice(0, 10).join('\n');
            if (!summed && file !== 'frames.c') return 'no MD5 checksums';
            if (obj && !r.nrets) return 'no frame table entries checked';
            if (file === 'vars.c') {
              // (WebAssembly: the variables at -O0, in their frame slots from the
              // frame's local; optimized code's are not described there, and a
              // thread-local has no one location)
              const wasm = t.startsWith('wasm');
              if (wasm && lvl !== '-O0') {
                // (optimized: the variables in the functions' locals, DW_OP_WASM_location 0)
                const errs = checkWasmLocals(r.dw);
                return errs.length ? errs.join('\n') : (r.nvars ? null : 'no variables');
              }
              const errs = checkVars(r.dw, { O0: lvl === '-O0', tls: !wasm, src, markLine, machine: t.startsWith('x86') ? 'x64' : 'a64' });
              errs.push(...checkMacros(r.dw, src, markLine));
              return errs.length ? errs.join('\n') : null;
            }
            if (file === 'shared.ax') return null;  // (checkDebug: every function has its subprogram)
            if (file === 'vars.ax') {
              // (-O2 without wide vector registers: the vector in pieces)
              if (lvl === '-O2' && !t.startsWith('wasm') && !t.startsWith('x86_64-windows') && !t.startsWith('aarch64-windows')) {
                const errs = checkAxWide(r.dw);
                return errs.length ? errs.join('\n') : null;
              }
              if (lvl !== '-O0') return null;
              const errs = checkAxVars(r.dw);
              if (t === 'x86_64' && !obj) {
                // (--debug-language=axiom: the units of Axiom's own code, 0x8a78)
                const o = `${base}-g1/vendor`;
                const rv = await spawnAsync(compiler, ['build', src, `--target=${t}`, lvl, '-g', '--debug-language=axiom', '-o', o],
                  { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
                if (rv.status !== 0) return `build failed:\n${rv.stdout}${rv.stderr}`;
                const rd = checkDebug(loadImage(fs.readFileSync(o)), { cfi: true });
                errs.push(...rd.errs, ...checkAxVars(rd.dw, { lang: 0x8a78 }));
              }
              return errs.length ? errs.join('\n') : null;
            }
            const lines = lang === 'c' ? ['add-sum', 'many-loop', 'vla-decl', 'tail-call'] : ['many-loop', 'tail-call'];
            for (const m of lines) {
              const at = addrsOfLine(r.dw, `frames.${lang}`, markLine(src, m));
              if (!at.length) return `no code for the line marked ${m}`;
            }
            if (lang === 'c' && lvl === '-O0') {
              const at = addrsOfLine(r.dw, 'generated.y', 501);
              if (!at.length) return 'no code for generated.y:501 (#line)';
              const sp = subprogramAt(r.dw, at[0]);
              if (!sp || sp.attrs.get(0x03) !== 'presumed') return 'generated.y:501 is not in presumed';
            }
            return null;
          };
        }
      }
    }
  }
  // Windows (x64 and ARM64): the program database (pdb.mjs: its structure,
  // every type index resolvable, every scope closed, every location's range
  // in its procedure), two builds the same, -g changing no code, and
  // vars.c's variables there (at -O0 each with a location).
  for (const file of ['frames.c', 'frames.ax', 'vars.c', 'vars.ax', 'shared.ax']) {
    const src = path.join(ddir, file);
    for (const t of ['x86_64-windows', 'aarch64-windows']) {
      for (const lvl of ['-O0', '-O2']) {
        dcases[`${file} ${t} ${lvl}`] = async () => {
          const dir = path.join(tmp, `debug-${file}-${t}${lvl}`);
          fs.mkdirSync(dir, { recursive: true });
          const exe = path.join(dir, 'prog.exe'), pdbf = path.join(dir, 'prog.pdb');
          const env = { ...process.env, AXIOM_CACHE: path.join(tmp, `debug-cache-${t}`) };
          const got = [];
          for (const g of [true, true, false]) {
            const r = await spawnAsync(compiler, ['build', src, `--target=${t}`, lvl, ...(g ? ['-g'] : []), '-o', exe],
              { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
            if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
            if (g && got.length === 0) {
              const pe = checkPEFile(exe, { arm64: t.startsWith('aarch64') });
              if (pe.errs.length) return pe.errs.slice(0, 20).join('\n');
            }
            got.push([fs.readFileSync(exe), fs.existsSync(pdbf) ? fs.readFileSync(pdbf) : Buffer.alloc(0)]);
          }
          if (!got[0][0].equals(got[1][0]) || !got[0][1].equals(got[1][1])) return 'two builds differ';
          const text = (d) => {
            const pe = d.readUInt32LE(0x3c), h = pe + 24 + d.readUInt16LE(pe + 20);
            return d.toString('latin1', h, h + 5) === '.text' ? d.subarray(d.readUInt32LE(h + 20), d.readUInt32LE(h + 20) + d.readUInt32LE(h + 8)) : Buffer.alloc(0);
          };
          if (text(got[0][0]).length !== text(got[2][0]).length || !text(got[0][0]).length) return '-g changed the code';
          // (the objects' instructions and relocations, normalised: the same)
          const objs = [];
          for (const g of [true, false]) {
            const o = path.join(dir, `prog${g ? '-g' : ''}.o`);
            const r = await spawnAsync(compiler, ['build', src, `--target=${t}`, lvl, ...(g ? ['-g'] : []), '--emit=obj', '-o', o],
              { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
            if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
            objs.push(fs.readFileSync(o));
          }
          if (!objText(objs[0]).equals(objText(objs[1])) || objRelocs(objs[0]) !== objRelocs(objs[1]) || !objRelocs(objs[0]).length) return '-g changed the object\'s code';
          const r = checkPDB(got[0][1]);
          if (r.errs.length) return r.errs.slice(0, 20).join('\n');
          if (file !== 'vars.c') return null;
          // the variables of vars.c's functions (a block's own x too); at -O0
          // each with a location (no S_LOCAL without one: the VLA's v, held
          // through its address, has none)
          const want = { shadow: ['n', 'x', 'px', 'i', 'pr', 'w'], once: ['a', 'b', 's', 't'], vla: ['n', 'i'] };
          for (const [fn, names] of Object.entries(want)) {
            const p = r.procs.find((x) => x.name === fn);
            if (!p) return `no procedure ${fn}`;
            for (const n of names) {
              const l = p.locals.find((x) => x.name === n);
              if (!l) return `${fn}: no variable ${n}`;
              if (lvl === '-O0' && (l.flags & 0x100)) return `${fn}: ${n} has no location at -O0`;
            }
            if (fn === 'shadow' && p.locals.filter((x) => x.name === 'x').length < 2) return 'shadow: the inner x is missing';
          }
          // optimized: scaled inlined into main, an inline site (S_INLINESITE,
          // its inlinee's lines) with its variables, one located
          if (lvl !== '-O0') {
            if (!r.sites || !r.inlinees) return `no inline sites (${r.sites}) or inlinee lines (${r.inlinees})`;
            // (in main, or what main is inlined into)
            const ls = r.procs.flatMap((p) => p.locals).filter((x) => x.name === 'v' || x.name === 'm');
            if (!ls.some((x) => x.name === 'm') || ls.every((x) => x.flags & 0x100)) return 'scaled\'s variables are not in its inline site';
          }
          if (!r.types.some((x) => x.readUInt16LE(2) === 0x1505 && x.includes(Buffer.from('pair\0')))) return 'no struct pair';
          return null;
        };
      }
    }
  }
  // code in several sections (debug/sections.c, --function-sections): a cold
  // function, one with a section attribute and main, each with an inline
  // instance of the same function; checkDebug (each subprogram and inline
  // instance in its function's code, the unit's ranges over the sections,
  // the line rows, the frame table of each section), the inline instances
  // where their callers are, and on Windows the PDB's inline sites
  for (const t of ['x86_64', 'aarch64', 'x86_64-windows', 'aarch64-windows']) {
    for (const lvl of ['-O0', '-O2']) {
      for (const obj of t.endsWith('windows') ? [false] : [false, true]) {
        dcases[`sections.c ${t} ${lvl}${obj ? ' object' : ''}`] = async () => {
          const src = path.join(ddir, 'sections.c');
          const win = t.endsWith('windows');
          const dir = path.join(tmp, `debug-sections-${t}${lvl}${obj ? '-o' : ''}`);
          fs.mkdirSync(dir, { recursive: true });
          const o = path.join(dir, win ? 'prog.exe' : 'prog');
          const env = { ...process.env, AXIOM_CACHE: path.join(tmp, `debug-cache-${t}`) };
          const r = await spawnAsync(compiler, ['build', src, `--target=${t}`, lvl, '-g', '--c-std=gnu17', '--function-sections',
            ...(obj ? ['--emit=obj'] : []), '-o', o], { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
          if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
          if (win) {
            const pe = checkPEFile(o, { arm64: t.startsWith('aarch64') });
            if (pe.errs.length) return pe.errs.slice(0, 20).join('\n');
            const p = checkPDB(fs.readFileSync(path.join(dir, 'prog.pdb')));
            if (p.errs.length) return p.errs.slice(0, 20).join('\n');
            for (const fn of ['rare', 'mine', 'main']) if (!p.procs.some((x) => x.name === fn)) return `no procedure ${fn}`;
            if (lvl !== '-O0' && p.sites < 3) return `${p.sites} inline sites, not one in each of rare, mine and main`;
            return null;
          }
          const img = loadImage(fs.readFileSync(o));
          const c = checkDebug(img, { cfi: true });
          if (c.errs.length) return c.errs.slice(0, 20).join('\n');
          if (obj && !c.nrets) return 'no frame table entries checked';
          const cu = c.dw.units[0].die;
          if (obj && !cu.attrs.has(0x55)) return 'the unit has no ranges (its code is in several sections)';
          const at = addrsOfLine(c.dw, 'sections.c', markLine(src, 'twice-body'));
          const subs = new Set(at.map((a) => (subprogramAt(c.dw, a) || { attrs: new Map() }).attrs.get(0x03)));
          if (lvl !== '-O0') {
            // (C's main is __axiom_c_main, which the start-up may inline)
            for (const fn of ['rare', 'mine', 'main']) {
              const names = fn === 'main' ? ['main', '__axiom_c_main', 'axiom.export.main'] : [fn];
              if (!names.some((x) => subs.has(x))) return `twice's line has no code in ${fn} (${[...subs].join(', ')})`;
            }
            if (c.ninlined < 3) return `${c.ninlined} inline instances`;
          }
          return null;
        };
      }
    }
  }
  // call frame information of assembly (debug/asm_cfi.c): a file-scope asm
  // procedure's .cfi_* directives, and an inline template's saved register
  for (const t of ['x86_64', 'aarch64', 'x86_64-macos', 'aarch64-macos']) {
    for (const lvl of ['-O0', '-O2']) {
      dcases[`asm_cfi.c ${t} ${lvl}`] = async () => {
        const src = path.join(ddir, 'asm_cfi.c');
        const o = path.join(tmp, `debug-asm-cfi-${t}${lvl}`, 'prog');
        fs.mkdirSync(path.dirname(o), { recursive: true });
        const env = { ...process.env, AXIOM_CACHE: path.join(tmp, `debug-cache-${t}`) };
        const r = await spawnAsync(compiler, ['build', src, `--target=${t}`, lvl, '-g', '--c-std=gnu17', '-o', o],
          { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
        if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
        const mac = t.endsWith('macos'), x64 = t.startsWith('x86');
        const img = loadImage(fs.readFileSync(mac ? path.join(`${o}.dSYM/Contents/Resources/DWARF`, 'prog') : o));
        const dw = readDwarf(img);
        const fn = (n) => (img.funcs || []).find((f) => f.name === n);
        const fdeOf = (f) => dw.fdes.find((d) => d.low === f.addr);
        const show = (st) => `CFA ${st.cfa} ${[...st.regs].map(([k, v]) => `${k}:${v}`).join(' ')}`;
        const isExpr = (x, r) => x.regs.has(r) && x.regs.get(r)[0] === 'expr';
        // (Mach-O's symbols have no sizes: asmf's FDE is the one of its size, inl's the one with expressions)
        const asmf = mac ? dw.fdes.filter((d) => d.high - d.low === (x64 ? 17 : 28)).map((d) => ({ addr: d.low, size: d.high - d.low }))[0] : fn('asmf');
        const inl = mac ? dw.fdes.filter((d) => d.rows.some((x) => isExpr(x, x64 ? 3 : 19))).map((d) => ({ addr: d.low }))[0] : fn('inl');
        if (!asmf || !inl) return 'no symbol asmf or inl';
        const fa = fdeOf(asmf);
        if (!fa || fa.high !== asmf.addr + asmf.size) return 'no FDE (or of another size) for asmf';
        // (offset, CFA register and offset, a register and its rule) at points of asmf
        const want = x64
          ? [[0, 7, 8, 3, 'u'], [1, 7, 16, 3, 'off,-16'], [3, 7, 24, 12, 'off,-24'], [7, 7, 32, 3, 'off,-16'],
             [13, 7, 24, 12, 'off,-24'], [15, 7, 16, 12, 'same'], [16, 7, 8, 3, 'same']]
          : [[0, 31, 0, 29, 'u'], [4, 31, 32, 30, 'off,-24'], [8, 29, 32, 29, 'off,-32'], [12, 29, 32, 19, 'off,-16'],
             [20, 29, 32, 19, 'same'], [24, 31, 0, 30, 'same']];
        for (const [off, cr, co, reg, rule] of want) {
          const st = frameAt(fa, asmf.addr + off);
          const got = st.regs.has(reg) ? String(st.regs.get(reg)) : 'u';
          if (st.cfa[0] !== cr || st.cfa[1] !== co || got !== rule) return `asmf+${off}: ${show(st)}`;
        }
        // inl: the saved register's rule is an expression (from the stack
        // pointer) while the template has it on the stack, and its own
        // value again at the end; the CFA is the frame pointer's throughout
        const fi = fdeOf(inl);
        if (!fi) return 'no FDE for inl';
        const reg = x64 ? 3 : 19, fp = x64 ? 6 : 29;
        const exprs = fi.rows.filter((x) => x.regs.has(reg) && x.regs.get(reg)[0] === 'expr');
        if (exprs.length < (x64 ? 2 : 1)) return `inl: no rows with the saved register: ${fi.rows.map(show).join('; ')}`;
        if (exprs.some((x) => x.cfa[0] !== fp)) return 'inl: the CFA is not the frame pointer\'s while the template runs';
        // (x86-64: at rsp + 0 after the push, at rsp + 8 after the second)
        if (x64 && (exprs[0].regs.get(reg)[1] !== '7700' || !exprs.some((x) => x.regs.get(reg)[1] === '7708')))
          return `inl: the saved register's rules: ${exprs.map(show).join('; ')}`;
        const after = fi.rows[fi.rows.indexOf(exprs[exprs.length - 1]) + 1];
        if (!after || (after.regs.has(reg) && after.regs.get(reg)[0] === 'expr')) return 'inl: the register is not given back';
        if (mac) return null;
        // Linux: .eh_frame has asmf's rows; the other directives (asmsig,
        // asmdbg, asmeh: asm_cfi.c)
        const eh = readEhFrame(img), ehOf = (f) => eh.find((d) => d.low === f.addr);
        const same = (a, b) => JSON.stringify(a.rows.map(show)) === JSON.stringify(b.rows.map(show));
        if (!ehOf(asmf) || !same(ehOf(asmf), fa)) return 'asmf: its .eh_frame FDE is not its .debug_frame one';
        const sig = fn('asmsig'), dbg = fn('asmdbg'), ehf = fn('asmeh');
        if (!sig || !dbg || !ehf) return 'no symbol asmsig, asmdbg or asmeh';
        const es = ehOf(sig);
        if (!es || !es.cie.signal || es.cie.ra !== 5) return `asmsig: ${es ? `augmentation ${es.cie.aug}, return column ${es.cie.ra}` : 'no FDE'}`;
        if (!x64 && !/B/.test(es.cie.aug + '') ) return `asmsig: augmentation ${es.cie.aug}`;
        if (!x64 && !/G/.test(es.cie.aug)) return `asmsig: augmentation ${es.cie.aug}`;
        const last = es.rows[es.rows.length - 1];
        if (String(last.regs.get(reg)) !== 'val,8') return `asmsig: ${show(last)}`;
        const ds = fdeOf(sig);
        if (!ds || !same(ds, es)) return 'asmsig: its .debug_frame FDE differs';
        if (ehOf(dbg) || !fdeOf(dbg)) return 'asmdbg: not in .debug_frame only';
        if (!ehOf(ehf) || fdeOf(ehf)) return 'asmeh: not in .eh_frame only';
        return null;
      };
    }
  }
  // line information of assembly sources: each statement's line (.S and
  // .s), and what .file and .loc say where they do
  for (const t of ['x86_64', 'aarch64', 'x86_64-macos', 'aarch64-macos']) {
    dcases[`assembly sources' lines ${t}`] = async () => {
      const dir = path.join(root, 'cmd/axiom/internal/tests/c/mix/asm_units');
      const loc = path.join(tmp, `debug-asm-loc-${t}.s`);
      fs.writeFileSync(loc, '    .file 1 "virtual.c"\n    .text\n    .globl asm_loc\nasm_loc:\n    .loc 1 42\n' +
        (t.startsWith('x86') ? '    nop\n    ret\n' : '    nop\n    ret\n'));
      const o = path.join(tmp, `debug-asm-lines-${t}`, 'prog.o');
      fs.mkdirSync(path.dirname(o), { recursive: true });
      const env = { ...process.env, AXIOM_CACHE: path.join(tmp, `debug-cache-${t}`) };
      const r = await spawnAsync(compiler, ['build', path.join(dir, 'calls.c'), path.join(dir, 'routines.S'), path.join(dir, 'table.s'), loc,
        `--target=${t}`, '-g', '--emit=obj', '-o', o], { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
      if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
      const dw = readDwarf(loadImage(fs.readFileSync(o)));
      const lines = fs.readFileSync(path.join(dir, 'routines.S'), 'utf8').split('\n');
      const first = lines.findIndex((l) => l.includes(t.startsWith('x86') ? 'xorl %eax, %eax' : 'mov x2, #0')) + 1;
      const loop = lines.findIndex((l) => l.includes(t.startsWith('x86') ? 'addq (A0), %rax' : 'ldr x3, [x0], #8')) + 1;
      for (const n of [first, loop]) if (!addrsOfLine(dw, 'routines.S', n).length) return `no code for routines.S:${n}`;
      if (!addrsOfLine(dw, 'virtual.c', 42).length) return 'no code for virtual.c:42 (.loc)';
      return null;
    };
  }
  // ... and on Windows, in the program database's line tables
  for (const t of ['x86_64-windows', 'aarch64-windows']) {
    dcases[`assembly sources' lines ${t}`] = async () => {
      const dir = path.join(tmp, `debug-asm-lines-${t}`);
      fs.mkdirSync(dir, { recursive: true });
      const loc = path.join(dir, 'loc.s'), main = path.join(dir, 'main.c'), exe = path.join(dir, 'prog.exe');
      fs.writeFileSync(loc, '    .file 1 "virtual.c"\n    .text\n    .globl asm_loc\nasm_loc:\n    .loc 1 42\n    nop\n' +
        '    .loc 1 43\n    ret\n');
      fs.writeFileSync(main, 'void asm_loc(void);\nint main(void) { asm_loc(); return 0; }\n');
      const env = { ...process.env, AXIOM_CACHE: path.join(tmp, `debug-cache-${t}`) };
      const r = await spawnAsync(compiler, ['build', main, loc, `--target=${t}`, '-g', '-o', exe],
        { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
      if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
      const pdb = fs.readFileSync(path.join(dir, 'prog.pdb'));
      const c = checkPDB(pdb);
      if (c.errs.length) return c.errs.slice(0, 20).join('\n');
      if (!pdb.includes('virtual.c')) return 'no file virtual.c (.file) in the program database';
      for (const n of [42, 43]) if (!c.lines.includes(n)) return `no line ${n} (.loc) in the program database`;
      return null;
    };
  }
  // two builds at different times are the same (the predefined macros'
  // <built-in>, whose MD5 the line table has, holds no __DATE__ or __TIME__)
  dcases['the same at another time'] = async () => {
    const outs = [];
    for (const [k, when] of ['0', '1000000000'].entries()) {
      const o = path.join(tmp, `debug-when-${k}`, 'prog.o');
      fs.mkdirSync(path.dirname(o), { recursive: true });
      const env = { ...process.env, SOURCE_DATE_EPOCH: when, AXIOM_CACHE: path.join(tmp, `debug-cache-when-${k}`) };
      const r = await spawnAsync(compiler, ['build', path.join(root, 'cmd/axiom/internal/tests/c/run/tail_calls.c'),
        `-I${path.join(root, 'cmd/axiom/internal/tests/c')}`, '--c-std=gnu17', '-O2', '--target=x86_64', '-g', '--emit=obj', '-o', o],
        { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
      if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
      outs.push(fs.readFileSync(o));
    }
    return outs[0].equals(outs[1]) ? null : 'the objects differ';
  };
  // enumerators of values a signed 64-bit one does not hold: unsigned
  // 64-bit (DW_FORM_udata), wider (DW_FORM_block1, the value in memory)
  for (const t of ['x86_64', 'aarch64', 'wasm32']) {
    dcases[`enumerators wider than 64 bits ${t}`] = async () => {
      const src = path.join(tmp, 'debug-enum-wide.c');
      fs.writeFileSync(src, 'typedef __int128 i128;\ntypedef unsigned __int128 u128;\n' +
        'enum Fixed : i128 { F_BIG = (i128)1 << 100, F_NEG = -((i128)1 << 90), F_ONE = 1, F_M1 = -1 };\n' +
        'enum UFixed : u128 { U_TOP = ~(u128)0, U_LOW = 3 };\nenum Past { P_ULL = 0xFFFFFFFFFFFFFFFFull, P_WIDE };\n' +
        'enum Fixed fv = F_BIG;\nenum UFixed uv = U_TOP;\nenum Past pv = P_WIDE;\nint main(void) { return fv == F_ONE; }\n');
      // (WebAssembly: the module, whose debug sections' references are resolved)
      const wasm = t.startsWith('wasm');
      const o = path.join(tmp, `debug-enum-wide-${t}`, wasm ? 'prog.wasm' : 'prog.o');
      fs.mkdirSync(path.dirname(o), { recursive: true });
      const env = { ...process.env, AXIOM_CACHE: path.join(tmp, `debug-cache-${t}`) };
      const r = await spawnAsync(compiler, ['build', src, '--c-std=gnu23', `--target=${t}`, '-g', ...(wasm ? [] : ['--emit=obj']), '-o', o],
        { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
      if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
      const dw = readDwarf(loadImage(fs.readFileSync(o)));
      const got = new Map();
      const walk = (d) => { if (d.tag === 0x28) got.set(d.attrs.get(0x03), d.attrs.get(0x1c)); d.children.forEach(walk); };
      for (const u of dw.units) walk(u.die);
      const val = (v) => BigInt.asIntN(128, v.reduce((a, b, k) => a | (BigInt(b) << BigInt(8 * k)), 0n));
      const want = { F_BIG: 1n << 100n, F_NEG: -(1n << 90n), F_ONE: 1n, F_M1: -1n, U_TOP: -1n, U_LOW: 3n,
                     P_ULL: (1n << 64n) - 1n, P_WIDE: 1n << 64n };
      for (const [n, v] of Object.entries(want)) {
        if (!got.has(n)) return `no enumerator ${n}`;
        // (a udata or sdata is read as a Number: compared as one)
        const g = got.get(n), ok = Buffer.isBuffer(g) ? val(g) === v : g === Number(v);
        if (!ok) return `${n} is ${Buffer.isBuffer(g) ? val(g) : g}, not ${v}`;
      }
      return null;
    };
  }
  // a variable computed from values held where nothing holds it any more
  // (dloc.ax, expr_of): a product of 64 bits from the halves of its
  // operands, a value sign-extended and shifted from its bits; for random
  // operands the expression gives the program's value (BigInt arithmetic of
  // 64 bits) and multiplies and shifts left no negative value past -2^63
  for (const t of ['x86_64', 'aarch64']) {
    dcases[`computed values ${t}`] = async () => {
      const src = path.join(tmp, `debug-computed-${t}.c`);
      fs.writeFileSync(src, 'volatile long sink;\n__attribute__((noinline)) void g(long v) { sink = v; }\n' +
        '__attribute__((noinline)) long f(long x, long y, int i) {\n    long p = x * y;\n    g(p);\n' +
        '    long q = (long)(i << 3) + x;\n    g(q);\n    g(0);\n    g(1);\n    return x + y + i;\n}\n' +
        'volatile double dsink;\n__attribute__((noinline)) void gd(double v) { dsink = v; }\n' +
        '__attribute__((noinline)) double fd(double x, double y, long n) {\n    double fprod = x * y;\n' +
        '    double fu = fprod + 1.25;\n    double fhalf = (double)n * 0.5;\n    double fv = fhalf - 3.0;\n' +
        '    gd(x);\n    gd(y);\n    gd(fu);\n    gd(fv);\n    return x;\n}\n' +
        'int main(void) { return (int)f(sink, sink + 3, (int)sink) + (int)fd(dsink, dsink, sink); }\n');
      const o = path.join(tmp, `debug-computed-${t}`, 'prog');
      fs.mkdirSync(path.dirname(o), { recursive: true });
      const env = { ...process.env, AXIOM_CACHE: path.join(tmp, `debug-cache-${t}`) };
      const r = await spawnAsync(compiler, ['build', src, '--c-std=gnu17', `--target=${t}`, '-O2', '-g', '-o', o],
        { encoding: 'utf8', cwd: root, env, timeout: compileTimeout });
      if (r.status !== 0) return `build failed:\n${r.stdout}${r.stderr}`;
      const dw = readDwarf(loadImage(fs.readFileSync(o)));
      const locs = new Map(), lunit = new Map();
      let seed = 12345n;
      const rnd = () => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return BigInt.asIntN(64, seed); };
      const walk = (d, u) => {
        if (d.tag === 0x34 && typeof d.attrs.get(0x02) === 'number') { locs.set(d.attrs.get(0x03), locList(dw, d.attrs.get(0x02))); lunit.set(d.attrs.get(0x03), u); }
        d.children.forEach((c) => walk(c, u));
      };
      for (const u of dw.units) walk(u.die, u);
      // floating-point values (fd's fprod, fhalf): computed by typed operations
      // where the system's debugger evaluates them (x86-64), from base
      // types of the unit; elsewhere none
      const typed = (l) => [0xa4, 0xa5, 0xa6, 0xa8, 0xa9].some((op) => l.expr.includes(op));
      for (const [name, want] of [['fprod', (fr, rg, e) => fr[e[1]] * fr[e[3 + 4 + 1]]], ['fhalf', (fr, rg, e) => Number(rg[e[0] - 0x70]) * 0.5]]) {
        const ls = (locs.get(name) || []).filter(typed), un = lunit.get(name);
        const base = (t) => { const d = un.dies.get(un.off + t); return d && d.tag === 0x24 ? { enc: d.attrs.get(0x3e), size: d.attrs.get(0x0b) } : null; };
        if (t !== 'x86_64') { if (ls.length) return `${name}: typed operations on ${t}`; continue; }
        // (fprod: DW_OP_regval_type xmmA, DW_OP_regval_type xmmB, DW_OP_mul; fhalf:
        // DW_OP_bregN 0, DW_OP_convert to a signed type of 64 bits, to the
        // double's, DW_OP_const_type 0.5, DW_OP_mul)
        const sh = name === 'fprod' ? (e) => e[0] === 0xa5 && e[7] === 0xa5 && e[14] === 0x1e
          : (e) => e[0] >= 0x70 && e[0] <= 0x8f && e[1] === 0 && e[2] === 0xa8;
        const ok = ls.filter((l) => sh(l.expr));
        if (!ok.length) return `${name}: never computed by typed operations (${(locs.get(name) || []).map((l) => Buffer.from(l.expr).toString('hex')).join(' ')})`;
        for (const l of ok) {
          for (let k = 0; k < 50; k++) {
            const regs = Array.from({ length: 32 }, rnd), fr = Array.from({ length: 33 }, () => Number(rnd()) / 2 ** 40);
            const v = evalTyped(l.expr, regs, fr, base);
            if (v === null || v !== want(fr, regs, l.expr)) return `${name}: ${Buffer.from(l.expr).toString('hex')} gives ${v}, not ${want(fr, regs, l.expr)}`;
          }
        }
      }
      for (const [name, rot] of [['p', true], ['q', false]]) {
        const ls = (locs.get(name) || []).filter((l) => l.expr.includes(0x9f) && l.expr[0] >= 0x70 && l.expr[0] <= 0x8f);
        if (!ls.length) return `${name}: never computed`;
        if (rot && !ls.some((l) => l.expr.includes(0x17))) return `${name}: no product from halves`;
        let done = 0;
        for (const l of ls) {
          // (of registers and the integer operations only)
          if (!evalComputed(l.expr, [])) continue;
          done++;
          for (let k = 0; k < 200; k++) {
            const regs = Array.from({ length: 32 }, rnd);
            const v = evalComputed(l.expr, regs);
            if (!v.exact) return `${name}: a multiplication or shift past -2^63`;
            // (the product of two registers: DW_OP_bregA 0 DW_OP_bregB 0 DW_OP_over ...)
            const e = l.expr, isb = (b) => b >= 0x70 && b <= 0x8f;
            if (rot && isb(e[0]) && e[1] === 0 && isb(e[2]) && e[3] === 0 && e[4] === 0x14 &&
                v.value !== BigInt.asIntN(64, regs[e[0] - 0x70] * regs[e[2] - 0x70])) {
              return `${name}: ${v.value}, not the product`;
            }
          }
        }
        if (!done) return `${name}: never computed from registers`;
      }
      return null;
    };
  }
  await section('debug information', dcases, { parallel: true, slow: true });
}
