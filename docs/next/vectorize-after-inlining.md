## Compiler

- At `-O2` and `-O3` the copy idioms and the vectorizer run once more after inlining, on
  the loops that had a bounds check in them before: a loop over two slices of different
  lengths (`for i in 0..s.len { d[i] = s[i] * k; }`), whose check a split of its range
  proves, and a loop whose check goes once it is inlined into a caller that knows the
  lengths. Such a copy or scaling loop is three to four times faster.
