## Standard library (breaking)

- `mem.free`, `mem.destroy`, `mem.realloc`, `mem.free_bytes` and `mem.realloc_bytes` are now
  `unsafe fn`: nothing proves that the memory isn't used afterwards or freed twice (spec
  §15.1). Write `defer unsafe(mem.free(buf));`. The error (`E0712`) comes with a fix that adds
  it. `E0711` still reports what is passed to them, so a second
  `unsafe(mem.free(buf))` is an error as before.
- `mem.Box.[T]` (one value) and `mem.Buf.[T]` (a slice) own memory and free it in `deinit`,
  without `unsafe`: for a buffer, `let mut b = mem.Buf.[u8].init(4096)!; defer b.deinit();`,
  and then `b.items_mut()`. `unsafe(mem.Buf.[u8].own(s))` takes over a slice that a function
  returned to be freed.
- These need `unsafe` with `--allow-unmarked` too, as every `unsafe fn` does.
