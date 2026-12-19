## Compiler

- At `-O2` and `-O3` a sum written with `+` is vectorized (x86-64 and AArch64):
  `for x in a { s += x; }` over elements of 8, 16 or 32 bits, into a sum of the same
  type or a wider one (`s += @as(i64, x)`). The additions are still checked: the
  vector loop computes the sum exactly, and when an addition could have overflowed
  the loop runs as it is written and traps where it did before. Such a loop is about
  six times faster; it used to need `+%` to be vectorized at all. Sums of 64-bit
  elements, and on x86-64 without SSE4.1 those of signed 8- and 32-bit elements,
  stay scalar.
