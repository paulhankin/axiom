## Compiler

- At `-O2` and `-O3` more loops are vectorized (x86-64 and AArch64):
  - a count of the elements in or out of a range
    (`if c >= '0' and c <= '9' { n += 1; }`), checked or wrapping;
  - a search for the first element an order's or a range's test holds for
    (`if a[i] < 0 { return i; }`), where only `==` and `!=` were;
  - a conversion between `i32` and `f32` elements
    (`d[i] = @int_from_float(i32, s[i])`, `@float_from_int`), with the
    arithmetic around it. The conversion to integers saturates as the scalar
    one does, NaN to zero.

  A store under a condition (`if c { a[i] = v; }`) stays a scalar loop: a
  vector store would write the elements the loop does not, which another
  thread may be writing.
