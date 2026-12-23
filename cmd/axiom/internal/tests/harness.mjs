// cmd/axiom/internal/tests/harness.mjs - the suite's machinery, apart from
// its tests (run.mjs): running processes, reading a test file's directives,
// and sections of cases with their results, timing and summary.
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

// spawnSync's result ({ status, signal, stdout, stderr, error }; text), as a
// promise. Honors cwd, env, input and timeout.
export function spawnAsync(cmd, args, opts = {}) {
  const { timeout, encoding, maxBuffer, input, ...rest } = opts;
  return new Promise((resolve) => {
    const out = [], err = [];
    let error, timer, done = false;
    const finish = (status, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, signal, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), error });
    };
    let p;
    try { p = spawn(cmd, args, { ...rest, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] }); } catch (e) { error = e; finish(null, null); return; }
    if (input !== undefined) { p.stdin.on('error', () => {}); p.stdin.end(input); }
    p.stdout.on('data', (b) => out.push(b));
    p.stderr.on('data', (b) => err.push(b));
    p.on('error', (e) => { error = e; if (p.pid === undefined) finish(null, null); });
    p.on('close', finish);
    if (timeout) timer = setTimeout(() => { error = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); p.kill('SIGTERM'); }, timeout);
  });
}

export function files(dir) {
  return fs.readdirSync(dir).filter(f => f.endsWith('.ax')).map(f => path.join(dir, f)).sort();
}

export function directives(src) {
  const d = { expect: [], trap: false, errors: [], warnings: [], flags: [], x64Flags: [], wasmFlags: [], wasmOnly: false, nativeOnly: false, linuxOnly: false, links: [], header: null };
  for (const [i, line] of src.split('\n').entries()) {
    let m;
    if ((m = line.match(/\/\/ expect: ?(.*)$/))) d.expect.push(m[1]);
    else if ((m = line.match(/\/\/ expect-warning: (W\d+)/))) d.warnings.push(`${m[1]} at line ${i + 1}`);
    else if (/\/\/ expect-trap\b/.test(line)) d.trap = true;
    else if ((m = line.match(/\/\/ expect-error: (E\d+)/))) d.errors.push(m[1]);
    else if (/^\/\/ error-lines: exact$/.test(line)) d.errorLines = true;
    else if ((m = line.match(/\/\/ flags: (.*)$/))) d.flags.push(...m[1].trim().split(/\s+/));
    else if ((m = line.match(/\/\/ x86-64-flags: (.*)$/))) d.x64Flags.push(...m[1].trim().split(/\s+/));
    else if ((m = line.match(/\/\/ wasm-flags: (.*)$/))) d.wasmFlags.push(...m[1].trim().split(/\s+/));
    else if (/\/\/ wasm-only\b/.test(line)) d.wasmOnly = true;
    else if (/\/\/ native-only\b/.test(line)) d.nativeOnly = true;
    else if (/\/\/ linux-only\b/.test(line)) d.linuxOnly = true;
    else if ((m = line.match(/\/\/ link: (\S+)/))) d.links.push(m[1]);
    else if ((m = line.match(/\/\/ header: (\S+)/))) d.header = m[1];
  }
  return d;
}

// Whether this processor has an extension, by its /proc/cpuinfo name
// (avx512f, avx2, ...). Where there is no /proc/cpuinfo it is assumed to.
let hostCpuFlags = null;
export const hostCpuHas = (name) => {
  if (hostCpuFlags === null) {
    try {
      const m = /^(?:flags|Features)\s*:\s*(.*)$/m.exec(fs.readFileSync('/proc/cpuinfo', 'utf8'));
      hostCpuFlags = m ? new Set(m[1].trim().split(/\s+/)) : undefined;
    } catch { hostCpuFlags = undefined; }
  }
  return hostCpuFlags === undefined || hostCpuFlags.has(name);
};

// The C front end's group (run.mjs, at the top): its cases are counted apart.
export const isCTest = (name) => /cmd\/axiom\/internal\/tests\/c\//.test(name) || /^C[ :]/.test(name) || /: C[ :]/.test(name);

// A suite: section() runs cases and records their results; summary() prints
// the failures, the slowest sections and the counts, and gives the exit
// status (0: all passed, 1: a test of the language failed, 3: only tests of
// the C front end did). root: the repository (byFile's names are relative
// to it); filter, listOnly, verbose, buildOnly, jobs: run.mjs's options;
// allTimes: list every section's time, not only the slowest.
export function createSuite({ root, filter, listOnly, verbose, buildOnly, quick = false, jobs, allTimes }) {
  let pass = 0, fail = 0, skip = 0;
  const failures = [], skips = [];
  let cPass = 0, cFail = 0, cSkip = 0;

  // One result: r is null (passed), a string (the problem), { skip: true,
  // reason }, or { problem, stderr } (stderr is shown, as the program wrote it).
  function record(name, r, ms, note) {
    const inC = isCTest(name);
    if (r && r.skip) {
      skip++;
      if (inC) cSkip++;
      skips.push(`${name}${r.reason ? `: ${r.reason}` : ''}`);
      if (verbose) console.log(`skip ${name}${r.reason ? ` (${r.reason})` : ''}`);
      return;
    }
    if (r && typeof r === 'object') {
      if (r.stderr) process.stderr.write(r.stderr);
      r = r.problem;
    }
    if (r) { fail++; if (inC) cFail++; failures.push(`FAIL ${name}: ${r}`); console.log(`FAIL ${name}`); }
    else { pass++; if (inC) cPass++; console.log(`ok   ${name}${ms === undefined ? '' : ` (${ms.toFixed(0)} ms)`}${note ? ` (${note})` : ''}`); }
  }

  // A section of the suite. `cases` maps names (after `prefix: `, when there
  // is one) to functions, sync or async. Options: parallel (run `jobs` at a
  // time, reporting in order); supported (a function: null, or the reason the
  // whole section is skipped, called only when a case passes the filter, so
  // an excluded section costs nothing); note (added to each ok line, e.g.
  // "built, not run: no Wine"); timed (false: no duration on the ok lines).
  // Each section's wall time goes in sectionTimes, which the summary reports
  // (the slowest, and with --times all of them).
  const sectionTimes = [];
  async function section(prefix, cases, opts = {}) {
    const t0 = process.hrtime.bigint(), before = pass + fail + skip;
    await sectionRun(prefix, cases, opts);
    const n = pass + fail + skip - before;
    if (!n) return;
    const first = Object.keys(cases).find((k) => !filter || (prefix ? `${prefix}: ${k}` : k).includes(filter)) || '';
    const label = prefix || (/\[[^\]]+\]$/.exec(first) || [])[0] || path.dirname(first);
    sectionTimes.push({ label, n, ms: Number(process.hrtime.bigint() - t0) / 1e6 });
  }
  async function sectionRun(prefix, cases, opts) {
    const entries = Object.entries(cases).map(([n, fn]) => [prefix ? `${prefix}: ${n}` : n, fn])
      .filter(([n]) => !filter || n.includes(filter));
    if (!entries.length) return;
    if (listOnly) { for (const [n] of entries) console.log(n); return; }
    if (quick && opts.slow && !filter) {
      for (const [n] of entries) record(n, { skip: true, reason: 'slow (--quick)' });
      return;
    }
    if (buildOnly && !opts.buildOnly) {
      for (const [n] of entries) record(n, { skip: true, reason: 'a build-only run (AXIOM_NATIVE_EXEC=none)' });
      return;
    }
    const unsupported = opts.supported ? await opts.supported() : null;
    if (unsupported) { for (const [n] of entries) record(n, { skip: true, reason: unsupported }); return; }
    const timed = opts.timed !== false;
    const run = async ([name, fn]) => {
      const t0 = process.hrtime.bigint();
      let r;
      try { r = await fn(); } catch (e) { r = `threw: ${e && e.stack ? e.stack : e}`; }
      return { name, r, ms: timed ? Number(process.hrtime.bigint() - t0) / 1e6 : undefined };
    };
    const show = ({ name, r, ms }) => record(name, r, ms, opts.note);
    if (!opts.parallel) {
      for (const e of entries) show(await run(e));
      return;
    }
    // `jobs` at a time, reported in order
    const results = new Array(entries.length), done = new Array(entries.length).fill(false);
    let next = 0, shown = 0;
    const worker = async () => {
      while (next < entries.length) {
        const i = next++;
        results[i] = await run(entries[i]);
        done[i] = true;
        while (shown < entries.length && done[shown]) show(results[shown++]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, entries.length) }, worker));
  }
  // A map of cases from files: name (relative to the repository, with a tag)
  // to fn(file).
  const byFile = (list, tag, fn) => Object.fromEntries(list.map((f) => [`${path.relative(root, f)}${tag ? ` ${tag}` : ''}`, () => fn(f)]));

  // before(): what the summary prints first (run.mjs: the overflow report)
  function summary(before = () => {}) {
    for (const f of failures) console.log('\n' + f);
    before();
    if (sectionTimes.length && !filter) {
      const byTime = [...sectionTimes].sort((a, b) => b.ms - a.ms);
      console.log(`\n${allTimes ? 'sections' : 'the slowest sections (--times lists all)'}, by wall time:`);
      for (const t of allTimes ? byTime : byTime.slice(0, 10)) console.log(`  ${(t.ms / 1000).toFixed(1).padStart(7)} s  ${String(t.n).padStart(5)} tests  ${t.label}`);
    }
    if (skip && !verbose) console.log(`\n${skip} skipped (--verbose names them)`);
    const counts = (p, f, s) => `${p} passed, ${f} failed${s ? `, ${s} skipped` : ''}`;
    console.log(`\nthe language: ${counts(pass - cPass, fail - cFail, skip - cSkip)}`);
    console.log(`the C front end (an experiment, docs/c.md): ${counts(cPass, cFail, cSkip)}`);
    console.log(`\n${counts(pass, fail, skip)}`);
    return fail > cFail ? 1 : fail ? 3 : 0;
  }
  return { section, byFile, summary };
}
