## Compiler

- At `-O2` and `-O3` more loops are vectorized (x86-64 and AArch64):
  - a fill of elements wider than a byte (`for i in 0..a.len { a[i] = v; }`);
  - a count of the elements a comparison holds for (`if x == k { n += 1; }`), whether
    the count is checked (`+`) or wraps (`+%`);
  - a sum that wraps into a wider type (`s +%= @as(u64, x)`);
  - a search for an element runs 32 bytes at a time with AVX2 (16 before).
- On x86-64 a checked addition or subtraction takes an operand straight from memory
  (`add (%rdi),%rsi; jo`), and the overflow test of a chain of constant additions,
  `(x + 1) + 2`, reads each addition's own flags.
