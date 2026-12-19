## Compiler

- A branch whose two ways each return a value (`if c { return a; } return b;`, a
  clamp written with early returns, a maximum) compiles to a conditional move
  (x86-64 `cmov`, AArch64 `csel`) where a branch that joins its values already
  did. The same limits apply: a few instructions on each side, none that can
  trap.
- A tested bit that picks a power of two (`if (x & 4) != 0 { return 16; } return 0;`)
  is the bit shifted to its place: a mask and a shift.
- An error caught in the function that made it (after inlining:
  `pick(v) catch 0`) no longer writes its error-return record before the
  `catch` discards it. Errors that leave the function, and traps, show the same
  traces as before.
