# Races on globals and HTTP handlers' contexts

## Language (breaking)

- A mutable global that threads use at the same time without a lock, one of them writing it,
  is now an error (`E0715`) if it can hold a pointer, a slice or a union, as a race on one can
  reach memory outside any object. For plain data it is a warning (`W0715`, on by default;
  `--no-warn=W0715`). The same goes for the context given to `lib/net/http`'s handlers, which
  run on several threads:

  ```axiom
  fn index(app: *mut App, req: *http.Request, res: *mut http.Response) !void {
      app.hits += 1;      // W0715: another thread may use it
  ```

- To update a program, hold a `sync.Mutex` for every use, use atomics (`sync.Atomic`), or make
  the global `threadlocal`. If something else keeps the uses apart, write `unsafe(...)` around
  one, or make the thread's function an `unsafe fn` (spec §12.8.2).
