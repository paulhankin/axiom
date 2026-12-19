## Compiler

- **Struct returns:** a struct an exported function returns through the C
  calling convention's result pointer is copied as one block (vector moves),
  where it was copied field by field. More generally, values loaded from
  consecutive places and stored to consecutive places are one block copy.
- **AArch64 leaf functions (Linux):** a function whose only calls are those of
  its traps (a bounds check, an overflow check) no longer sets up a frame;
  the frame record is made on the trap's path, and traces through such a
  function are unchanged. A function's result is computed in the result
  register, without a move before the return.
- **Slow paths:** larger unlikely regions, including ones that contain loops,
  are placed after the function's hot code, so a loop that has one (a vector
  that grows inside a push loop) is contiguous.
- **Smaller programs (Linux, `-O2` and above):** the run time's entry points
  (files, processes, sockets, name resolution, ...) are linked only when the
  program uses them. A program that uses none of them is about a third of its
  former size.
