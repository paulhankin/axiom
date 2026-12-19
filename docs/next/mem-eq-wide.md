## Compiler

- **`@mem_eq` compares 16 bytes at a time.** It compared one byte per step.
  Ranges of 16 bytes or more are compared in vectors, the last 16 bytes
  overlapping the ones before; shorter ones in two words, or three bytes below
  4. Only bytes of the two slices are read. String equality, `starts_with`,
  `ends_with` and substring search in `std/str` go through it: comparing two
  32 KB buffers is about 12 times faster, and two 12-byte strings about 8
  times.
