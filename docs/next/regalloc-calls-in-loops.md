## Compiler

- Native code: values that live across a call in a loop stay in callee-saved registers
  also where several conditions guard the call; since 0.3.0's pre-releases they could be
  stored and loaded again around each call.
- x86-64: the base of the addresses in a loop, when it is a pointer plus a variable and a
  constant, is computed once before the loop, not at each access.
- x86-64 with AVX: a vector sum that had to be kept on the stack is added to with one
  instruction that reads the stack, not a load and an addition.
