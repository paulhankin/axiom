// The packages section of the suite (see run.mjs).
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

export default async function packagesSection({ root, compiler, tmp, native, nativeTarget, extraFlags, runNative, runWasm, section }) {
  const pk = path.join(root, 'cmd/axiom/internal/tests/packages');
  const env = { ...process.env, AXIOM_CACHE: path.join(tmp, 'cache') };
  const ph = (args, cwd, extraEnv) => spawnSync(compiler, [...args, ...extraFlags], {
    encoding: 'utf8', cwd: cwd || root, env: extraEnv ? { ...env, ...extraEnv } : env });
  const git = (args, cwd) => spawnSync('git', args, { encoding: 'utf8', cwd,
    env: { ...env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const tgt = native ? [nativeTarget] : [];
  async function buildRun(dir, cwd, extraEnv) {
    const out = path.join(tmp, 'pkg-' + path.basename(dir) + (native ? '' : '.wasm'));
    const c = ph(['build', dir, '--format=agent-json', '-o', out, ...tgt], cwd, extraEnv);
    if (c.status !== 0) return { problem: `compilation failed:\n${c.stdout}${c.stderr}` };
    const r = native ? await runNative(out) : await runWasm(out);
    if (r.stderr) process.stderr.write(r.stderr);
    return { out: r.out.join('\n'), trapped: r.trapped };
  }
  function tested(dir, cwd) {
    const c = ph(['test', dir, '--format=agent-json', ...tgt], cwd);
    try { return JSON.parse(c.stdout); } catch { return { status: 'bad', output: c.stdout + c.stderr, tests: [] }; }
  }
  function errorCodes(dir, extraEnv) {
    const c = ph(['check', dir, '--format=agent-json'], root, extraEnv);
    try { return JSON.parse(c.stdout).diagnostics.map((x) => x.code); } catch { return [`bad output: ${c.stdout}${c.stderr}`]; }
  }
  const names = (j) => j.tests.map((t) => t.name).sort().join(',');
  await section('packages', {
    'build and run app': async () => {
      const r = await buildRun(path.join(pk, 'app'));
      return r.problem || (r.out !== '81 100 5 20' ? `output: ${r.out}` : null);
    },
    'test runs only the root package': async () => {
      const j = tested('.', path.join(pk, 'app'));
      return j.status === 'pass' && names(j) === 'app uses mathlib' ? null : JSON.stringify(j);
    },
    'test loads every source of the package': async () => {
      const j = tested(path.join(pk, 'mathlib'));
      return j.status === 'pass' && names(j) === 'square,sum' ? null : JSON.stringify(j);
    },
    'undeclared dependency': async () => (errorCodes(path.join(pk, 'errors/undeclared')).includes('E0214') ? null : errorCodes(path.join(pk, 'errors/undeclared')).join()),
    'package name conflict': async () => (errorCodes(path.join(pk, 'errors/conflict')).includes('E0213') ? null : 'no E0213'),
    'package import paths stay in the package': async () => {
      const c = errorCodes(path.join(pk, 'errors/escape'));
      return c.length === 2 && c.every((x) => x === 'E0218') ? null : c.join();
    },
    'an internal import reported from inside the internal tree': async () => {
      // the message names the tree that may import the module (here not under the working directory)
      const lib = fs.realpathSync(path.join(root, 'cmd/axiom/internal/tests/lib'));
      const c = ph(['check', path.join(root, 'cmd/axiom/internal/tests/errors/import_internal.ax')], path.join(lib, 'internal'));
      const want = `error[E0219]: 'answer.ax' is internal: only modules under '${lib}' may import it`;
      return c.status === 1 && (c.stdout + c.stderr).includes(want) ? null : `status ${c.status}:\n${c.stdout}${c.stderr}`;
    },
    'missing path dependency': async () => (errorCodes(path.join(pk, 'errors/missingdep')).includes('E0217') ? null : 'no E0217'),
    'invalid manifest': async () => {
      const c = errorCodes(path.join(pk, 'errors/badmanifest'));
      return c.length === 4 && c.every((x) => x === 'E0215') ? null : c.join();
    },
    'a package that needs a newer compiler': async () => {
      const c = errorCodes(path.join(pk, 'errors/newer'));
      return c.length === 1 && c[0] === 'E0220' ? null : c.join();
    },
    'git dependency': async () => {
      const repo = path.join(tmp, 'gitutil');
      fs.cpSync(path.join(pk, 'util'), repo, { recursive: true });
      for (const a of [['init', '-q'], ['add', '.'], ['commit', '-q', '-m', 'util']]) {
        const r = git(a, repo);
        if (r.status !== 0) return `git ${a[0]}: ${r.stderr}`;
      }
      const rev = git(['rev-parse', 'HEAD'], repo).stdout.trim();
      const app = path.join(tmp, 'gitapp');
      fs.mkdirSync(path.join(app, 'src'), { recursive: true });
      const manifestWithUrl = (u, r) => `[package]\nname = "gitapp"\n\n[dependencies]\nutil = { git = "${u}", rev = "${r}" }\n`;
      const manifest = (r) => manifestWithUrl(repo, r);
      fs.writeFileSync(path.join(app, 'src/main.ax'),
        'import "pkg:util" as util;\nimport "std/io" as io;\n\nexport fn main() i32 {\n' +
        '    io.stdout().print_i64(util.clamp(42, 0, 7)) catch return 1;\n    return 0;\n}\n');
      // Without AXIOM_ALLOW_LOCAL_GIT, non-https URLs must be rejected cleanly with E0215.
      for (const badUrl of [repo, `file://${repo}`, 'ssh://example.invalid/x.git', 'ext::sh -c id']) {
        fs.writeFileSync(path.join(app, 'axiom.toml'), manifestWithUrl(badUrl, rev));
        const badCodes = errorCodes(app);
        if (!badCodes.includes('E0215')) return `non-https url ${badUrl}: ${badCodes.join()}`;
      }
      // `axiom check` must not fetch uncached https:// dependencies automatically (E0216).
      fs.writeFileSync(path.join(app, 'axiom.toml'), manifestWithUrl('https://example.invalid/x.git', rev));
      const noFetchCodes = errorCodes(app);
      if (!noFetchCodes.includes('E0216')) return `check offline no-fetch: ${noFetchCodes.join()}`;
      // With AXIOM_ALLOW_LOCAL_GIT=1, local git repo builds and populates the cache.
      const allowLocal = { AXIOM_ALLOW_LOCAL_GIT: '1' };
      fs.writeFileSync(path.join(app, 'axiom.toml'), manifest(rev));
      for (let i = 0; i < 2; i++) {  // the second build uses the cache
        const r = await buildRun(app, root, allowLocal);
        if (r.problem || r.out !== '7') return r.problem || `output: ${r.out}`;
      }
      // Once cached, even `axiom check` with no-fetch succeeds against the cache hit.
      const cachedCheck = errorCodes(app, allowLocal);
      if (cachedCheck.length !== 0) return `cached check: ${cachedCheck.join()}`;
      fs.writeFileSync(path.join(app, 'axiom.toml'), manifest('0'.repeat(40)));
      const codes = errorCodes(app, allowLocal);
      if (!codes.includes('E0216')) return `bad rev: ${codes.join()}`;
      // a revision that is not a full hash names a path in the cache (':/text' picks a commit by its message)
      fs.writeFileSync(path.join(app, 'axiom.toml'), manifest(':/../../escape'));
      const short = errorCodes(app, allowLocal);
      return short.length === 1 && short[0] === 'E0215' ? null : `rev ':/...': ${short.join()}`;
    },
    'no manifest from a directory anyone may write to': async () => {
      const shared = path.join(tmp, 'shared');
      fs.mkdirSync(path.join(shared, 'work'), { recursive: true });
      fs.chmodSync(shared, 0o1777);
      fs.writeFileSync(path.join(shared, 'axiom.toml'), '[package]\nname = "planted"\n\n[dependencies]\nx = { path = "missing" }\n');
      fs.writeFileSync(path.join(shared, 'work/main.ax'), 'export fn main() i32 {\n    return 0;\n}\n');
      const codes = errorCodes(path.join(shared, 'work/main.ax'));
      return codes.length === 0 ? null : codes.join();
    },
    'axiom new': async () => {
      const c = ph(['new', 'fresh'], tmp);
      if (c.status !== 0) return `status ${c.status}: ${c.stdout}${c.stderr}${c.error || ''}`;
      const j = tested('.', path.join(tmp, 'fresh'));
      return j.status === 'pass' && names(j) === 'add' ? null : JSON.stringify(j);
    },
  });
}
