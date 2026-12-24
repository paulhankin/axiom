## Compiler

- Native code: a value that has to live on the stack in one part of a function, and that
  a loop later reads, is loaded once before the loop instead of in each pass, where a
  register is free for it all through the loop. Large functions with many loops gain most.
