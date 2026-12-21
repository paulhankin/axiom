## Language

- `unsafe { ... }`, `unsafe(e)` and `unsafe fn` (spec §12.9) mark the code that relies on
  a promise the compiler can't check: the raw-pointer builtins (`@ptr_add`, `@ptr_sub`,
  `@ptr_from_int`, `@ptr_cast`, `@slice_from_ptr`, and `@bit_cast` and `@cast_slice`
  when they can make pointers), C functions, and functions declared `unsafe`. Using an
  `unsafe fn` outside `unsafe` is an error (`E0712`). The other operations are still
  allowed outside it, and are to become errors in a later release: `--warn=W0712` finds
  them. An `unsafe` that nothing needs is a warning (`W0713`).

## Tools

- `axiom audit` checks a program and lists those operations by package, dependencies
  included, with whether each is in `unsafe`. `--all` lists those of `std` and `lib` too;
  `--format=agent-json` prints them as JSON.
- `axiom check <package dir>` no longer fails when the directory has the package's name
  and is in the current directory.
