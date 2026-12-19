## Compiler

- **Fast paths past a `sync.Once`:** a function that calls a `Once` (the hash
  functions' key, through every `Map` lookup) no longer saves callee-saved
  registers for the values it holds across that call. The path of the
  `Once`'s first call is weighed as a trap's path is: the values are stored
  and reloaded there, its wait loop included. The rule is one of branch
  prediction: where an equality test of a shared state has a
  compare-exchange on its unequal side only, that side is the seldom one.
  `Map.find` saves one register where it saved five.
- **Stores before calls:** a value kept in memory across a call is stored
  where it was last used, before the call's arguments are built, so its
  register is free for them. Before, a value held up to a call of six
  arguments could only be in a callee-saved register.
