// The host.mjs self-test section of the suite (see run.mjs).
import { Worker } from 'worker_threads';
import { createHost } from '../../../../../std/internal/runtime/host.mjs';

export default async function hostSection({ native, section }) {
  if (native) return;
  await section('host', {
    // A socket request completes with a store and then a notify (see
    // std/internal/runtime/net_worker.mjs). A thread that sees the store before it sleeps
    // returns at once, and that request's notify comes later: it must not
    // complete the thread's next request, which would return the previous
    // result (a read returning a write's count, with stale data).
    'net requests wait for their own completion': async () => {
      const helper = new Worker(`
        const { parentPort } = require('worker_threads');
        parentPort.on('message', ({ ctrl, delay, result }) => setTimeout(() => {
          const c = new Int32Array(ctrl);
          if (result !== undefined) { Atomics.store(c, 1, result); Atomics.store(c, 0, 1); }
          Atomics.notify(c, 0);
        }, delay));`, { eval: true });
      let requests = 0;
      const port = {
        postMessage(m) {
          const c = new Int32Array(m.ctrl);
          if (++requests === 1) {
            // done before the caller waits; notified 50 ms later
            Atomics.store(c, 1, m.payload.length);
            Atomics.store(c, 0, 1);
            helper.postMessage({ ctrl: m.ctrl, delay: 50 });
          } else {
            new Uint8Array(m.data).set([7, 7, 7]);
            helper.postMessage({ ctrl: m.ctrl, delay: 300, result: 3 });
          }
        },
        close() {},
      };
      const host = createHost({ netPort: port });
      host.setMemory(new WebAssembly.Memory({ initial: 1 }));
      const net = host.imports.axiom;
      const wrote = net.ax_sock_write(3, 0, 5);
      const got = net.ax_sock_read(3, 64, 16);
      const data = Array.from(new Uint8Array(host.memory().buffer, 64, 3));
      host.close();
      await helper.terminate();
      return wrote === 5 && got === 3 && data.join() === '7,7,7' ? null : `write returned ${wrote}, read ${got} [${data}]`;
    },
  });
}
