# The borrowing rules

## Language

- A module that starts with `@borrows;` is checked by stricter rules (spec §12.10): each function
  must show that no pointer or slice it uses is dangling, from the signatures of what it calls.
  What the compiler cannot follow is an error, `E0716`, unless it is in `unsafe(...)`. Other modules
  are checked as before.
- A signature can say where its result points, `fn before(a: []u8, b: []u8) []u8 from a`, and what it
  stores, `fn set(t: *mut Names, s: []u8) void keeps s`. Without clauses, a result points into `self`,
  or into any argument if there is none, and nothing is stored.
- `from self.ar` says that a result is in the memory of the `Arena` in the field `ar`: such a view lasts
  until the arena's `deinit`, whatever else the object does in between.
- To change a module over, add `@borrows;`, run `axiom check` on it, and go through the errors:
  take a view again after its owner changed, copy a field before the change, add a clause, or write
  `unsafe` where you know better.

## Standard library

- `mem.replace(p, v)` puts `v` in `p.*` and returns what was there: it takes a value that owns memory
  out of a field.
- 36 modules of `std` (the collections but `vec`, `hash`, `math`, `net`, `time`, `os/cli`,
  `os/term`, `thread/pool`) and all of `lib` but five modules say `@borrows;`. The five are
  `graphics/svg`, `graphics/gpu`, `graphics/d3d12`, and the internal shaping of
  Indic scripts and AAC decoder. The modules of `std` that the compiler is built from can follow once it
  is built by a compiler that knows the clauses.
- `lib/net/http2`: `Stream.headers()` is gone; `header_count()` and `header_at(i)` read the headers
  without allocating. An HTTP/2 server that ran out of memory could miss headers when it checked a
  request, and a client could return a response without all of its headers; the client's request now
  fails with `OutOfMemory`.
