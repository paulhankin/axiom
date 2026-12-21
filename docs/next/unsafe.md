## Language (breaking)

- Code that relies on a promise the compiler can't check must be marked with
  `unsafe { ... }` or `unsafe(e)` (spec §12.9); outside it is an error (`E0712`):
  - the raw-pointer builtins: `@ptr_add`, `@ptr_sub`, `@ptr_from_int`, `@ptr_cast`,
    `@slice_from_ptr`, `@memory_discard`, and `@bit_cast` and `@cast_slice` when they can
    make pointers;
  - C functions;
  - functions declared `unsafe fn`, which is new too;
  - `mem.alloc`, `mem.alloc_aligned`, `mem.new` and `mem.realloc` for types that can hold
    pointers. `mem.alloc_zeroed` and its like need no mark.

  To update a program, apply each error's fix, or look at the place first: the fix wraps
  the one operation, or names the zeroed function. `--allow-unmarked` turns the error off
  meanwhile, and `--warn=W0712` then lists what it allows. An `unsafe` that nothing needs
  is a warning (`W0713`).

## Tools

- `axiom audit` checks a program and lists those operations by package, dependencies
  included, with whether each is in `unsafe`. `--all` lists those of `std` and `lib` too;
  `--format=agent-json` prints them as JSON.
- `axiom check <package dir>` no longer fails when the directory has the package's name
  and is in the current directory.
