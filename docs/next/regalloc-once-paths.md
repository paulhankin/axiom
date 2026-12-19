## Compiler

- **Fast paths past a `sync.Once`:** a function that calls a `Once` (the hash
  functions' key, through every `Map` lookup) no longer saves callee-saved
  registers for the values it holds across that call. The path of the
  `Once`'s first call is weighed as a trap's path is: the values are stored
  and reloaded there, its wait loop included. The rule is one of branch
  prediction: where an equality test of a shared state has a
  compare-exchange on its unequal side only, that side is the seldom one.
  A global's address passed to a call on that path is built again after the
  call. A function shaped like the old `Map.find` saves no callee-saved
  register where it saved five.
- **Stores before calls:** a value kept in memory across a call is stored
  where it was last used, before the call's arguments are built, so its
  register is free for them. Before, a value held up to a call of six
  arguments could only be in a callee-saved register.
- **Frames of pushes only (x86-64, Linux):** a function that needs
  callee-saved registers but no stack slot, and whose only calls are its
  traps' (a loop holding more values than the caller-saved registers), no
  longer lowers the stack pointer after its pushes or restores it before its
  pops.

## Standard library

- **`std/collections/map`:** the probe loop is inlined into `find` (and so
  into `get`, `contains`, `remove`) and into `put`: a lookup makes one call
  less and sets up one frame, not two.
