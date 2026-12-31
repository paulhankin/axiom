// The GPU section of the suite (see run.mjs): std/par's gpu() with a stand-in for
// NVIDIA's driver library, whose kernels the PTX emulator runs (gpu/driver.c).
import fs from 'fs';
import path from 'path';
import { directives, spawnAsync } from '../harness.mjs';

export default async function gpuSection({ root, compiler, tmp, skipPlatform, compileTimeout, section }) {
  if (skipPlatform) return;
  const src = path.join(root, 'cmd/axiom/internal/tests/gpu');
  const work = path.join(tmp, 'gpu');
  const std = path.join(work, 'std');
  const lib = path.join(work, 'driver');
  const kernels = fs.readFileSync(path.join(root, 'cmd/axiom/internal/tests/run/kernels.ax'), 'utf8');
  const build = async (args, env = {}) => {
    const p = await spawnAsync(compiler, ['build', ...args, '--target=native'], { encoding: 'utf8', timeout: compileTimeout, env: { ...process.env, ...env } });
    if (p.status !== 0) throw new Error(`compiling ${args[0]}: ${p.stderr}`);
  };
  let made = null;
  // the driver, the emulator's process (in a copy of std, whose module it is), the programs
  const setup = () => made ??= (async () => {
    fs.mkdirSync(lib, { recursive: true });
    fs.cpSync(path.join(root, 'std'), std, { recursive: true });
    fs.copyFileSync(path.join(src, 'server.ax'), path.join(std, 'internal/par/server.ax'));
    // the suite's kernels, on gpu() for emulator()
    fs.mkdirSync(path.join(work, 'run'));
    fs.cpSync(path.join(root, 'cmd/axiom/internal/tests/lib'), path.join(work, 'lib'), { recursive: true });
    if (!kernels.includes('par.emulator()')) throw new Error('run/kernels.ax does not use par.emulator()');
    fs.writeFileSync(path.join(work, 'run/kernels.ax'), kernels.replace('par.emulator()', 'par.gpu()'));
    await Promise.all([
      build([path.join(src, 'driver.c'), '--emit=shared', '--c-lib=system', '--soname=libcuda.so.1', '-o', path.join(lib, 'libcuda.so.1')]),
      build([path.join(std, 'internal/par/server.ax'), '-O2', '-o', path.join(work, 'server')], { AXIOM_STD: std }),
      build([path.join(src, 'prog.ax'), '-O2', '-o', path.join(work, 'prog')]),
      build([path.join(work, 'run/kernels.ax'), `--link=${path.join(root, 'cmd/axiom/internal/tests/native_rt.ax')}`, '-O2', '-o', path.join(work, 'kernels')]),
    ]);
  })();
  const run = async (prog, args, env) => {
    await setup();
    return await spawnAsync(path.join(work, prog), args, { encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env } });
  };
  const gpu = (fault) => ({ LD_LIBRARY_PATH: lib, FAKE_GPU_SERVER: path.join(work, 'server'), FAKE_GPU: fault ?? '' });
  const expect = (p, status, out, err = '') => {
    if (p.stdout !== out) return `printed ${JSON.stringify(p.stdout)}, not ${JSON.stringify(out)}\n${p.stderr}`;
    if (!p.stderr.includes(err)) return `standard error lacks ${JSON.stringify(err)}: ${JSON.stringify(p.stderr)}`;
    if (status !== null && p.status !== status) return `exit status ${p.status}, not ${status}`;
    return null;
  };
  // (a program that uses gpu() is built for every target, though only two systems have one)
  await section('gpu on', Object.fromEntries(['x86_64', 'aarch64', 'x86_64-windows', 'aarch64-windows', 'x86_64-macos', 'aarch64-macos', 'wasm32', 'wasm64'].map((t) => [t, async () => {
    const p = await spawnAsync(compiler, ['build', path.join(src, 'prog.ax'), `--target=${t}`, '-O2', '-o', path.join(tmp, `gpu-${t}`)], { encoding: 'utf8', timeout: compileTimeout });
    return p.status === 0 ? null : p.stderr;
  }])), { parallel: true, note: 'built, not run' });
  await section('gpu', {
    'without a driver': async () => expect(await run('prog', ['one'], { LD_LIBRARY_PATH: '' }), 1, 'error NoGpu\n'),
    'copies, blocks and two devices': async () => expect(await run('prog', ['all'], gpu()), 0,
      'a GPU: ok\n' + 'saxpy: ok\n'.repeat(5) + 'nothing: ok\nlarge: ok\na second device: ok\nthe first again: ok\nwithout the second: ok\n'),
    'every kind of kernel': async () => expect(await run('kernels', [], gpu()), 0,
      directives(kernels).expect.join('\n') + '\n'),
    'a trap in a kernel': async () => {
      const p = await run('prog', ['trap'], gpu());
      return p.status === 0 ? 'no trap' : expect(p, null, 'a GPU: ok\n', 'trap T0001 (index out of bounds)');
    },
    'what is in a Buf stays on the GPU': async () => expect(await run('prog', ['bufs'], gpu('still')), 0, 'a GPU: ok\nin place: ok\n')
      ?? expect(await run('prog', ['slices'], gpu()), 0, 'a GPU: ok\nslices: ok\n')
      ?? expect(await run('prog', ['slices'], gpu('still')), 1, 'a GPU: ok\nerror Failed\n'),
    'a trap in a kernel of Bufs': async () => {
      const p = await run('prog', ['buftrap'], gpu());
      return p.status === 0 ? 'no trap' : expect(p, null, 'a GPU: ok\n', 'trap T0001 (index out of bounds)');
    },
    'no GPU': async () => expect(await run('prog', ['one'], gpu('none')), 1, 'error NoGpu\n'),
    'a GPU that is too old': async () => expect(await run('prog', ['one'], gpu('old')), 1, 'error NoGpu\n'),
    'no memory left': async () => expect(await run('prog', ['one'], gpu('full')), 1, 'a GPU: ok\nerror OutOfMemory\n'),
    'a kernel that the driver refuses': async () => expect(await run('prog', ['one'], gpu('badptx')), 1, 'a GPU: ok\nerror Failed\n',
      "the GPU's driver refused a kernel: ptxas application ptx input, line 1; error : made up\n"),
    'a driver that crashes': async () => expect(await run('prog', ['one'], gpu('crash')), 1, 'a GPU: ok\nerror Failed\n'),
  }, {
    supported: () => {
      if (process.platform !== 'linux') return 'a stand-in driver only for Linux';
      return fs.existsSync('/usr/include/stdio.h') ? null : "no headers of the system's C library";
    },
  });
}
