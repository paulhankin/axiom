## Compiler

- **Words written byte by byte.** In optimized builds, bytes gathered into a
  word with shifts and ors (`b[0] | b[1] << 8 | ...`, or a loop of
  `r = r << 8 | b[i]`) are one load, with a byte swap when the first byte is
  the highest. The loads may have bounds checks between them, but no store
  or call. Shifts and masks that reverse the bytes of a 32- or 64-bit value
  are one `bswap` (`rev` on AArch64), and `x << (k & 31) | x >> ((32 - k) & 31)`
  is a rotation by a variable count.
- **Floating-point minimum, maximum and clamp written with `if`** are
  `maxsd` and `minsd` on x86-64, where they were branches. The results are
  those of the tests as written, NaN and the zeros included.
- **Binary search.** The checks of `lo + (hi - lo) / 2`, of `a[mid]` and of
  `mid + 1` are proved away, and the step (`lo = mid + 1` or `hi = mid`) is
  two conditional moves. A search for keys in no order of an array the caches
  hold is about 2.5 times faster. One of an array far larger than the caches
  (hundreds of megabytes), or for keys in ascending order, is slower: the
  next element's load waits for the compare, where a branch started it
  early.
