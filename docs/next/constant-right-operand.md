## Compiler

- `if f() or true { … }` and `if f() and false { … }` did not evaluate `f()`: the
  constant decided which branch was compiled, and the whole condition was dropped with
  the other. The same happened where the right operand was a target condition, such as
  `if f() and @target_os("macos") { … }`. The left operand is now evaluated.
- On x86-64, an array in a function's frame is indexed from the frame's register also
  where its address is needed as a value elsewhere in the function. Before, the address
  then took a register of its own, which loops in large functions reloaded from the
  stack in each pass.
