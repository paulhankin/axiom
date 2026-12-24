## Language (breaking)

- Code that relies on a promise the compiler can't check must be marked with
  `unsafe { ... }` or `unsafe(e)` (spec §12.9); outside it is an error (`E0712`):
  - the raw-pointer builtins: `@ptr_add`, `@ptr_sub`, `@ptr_from_int`, `@ptr_cast`,
    `@slice_from_ptr`, `@memory_discard`, and `@bit_cast` and `@cast_slice` when they can
    make pointers;
  - the functions and variables of `extern "C"` blocks;
  - functions declared `unsafe fn`, which is new too;
  - `mem.alloc`, `mem.alloc_aligned`, `mem.new` and `mem.realloc` for types that can hold
    pointers. `mem.alloc_zeroed` and its like need no mark;
  - `thread.spawn`, `Pool.submit` and `Pool.run` given a value that can hold pointers, and
    `thread.parallel_for`: nothing checks that the memory outlives the thread, or races.

  To update a program, apply each error's fix, or look at the place first: the fix wraps
  the one operation, or names the zeroed function. `--allow-unmarked` turns the error off
  meanwhile, and `--warn=W0712` then lists what it allows. An `unsafe` that nothing needs
  is a warning (`W0713`).
- Returning or storing a pointer to a local is now an error (`E0710`) through calls too,
  such as `return first_word(buf[..])` with a local `buf` (spec §12.2). The compiler
  follows pointers through the whole program without annotations. Where it can't tell that
  the pointer isn't used afterwards, `unsafe(...)` around the call allows it.
- Using a local slice or pointer after the memory it points into was freed, or may have
  moved, is now an error (`E0711`), where the last release warned (`W0711`). It is seen
  through functions that free or move memory for the caller, through a second local for the
  same memory (`let b = a; mem.free(a); b[0]`), for a field
  (`mem.free(b.bytes); b.bytes[0]`), for a value returned past the `defer` that frees it
  (`defer mem.free(a); return a;`), and across the iterations of a
  loop, so `for x in v.items() { v.push(x)!; }` is an error. To update, take the slice again
  after the change, or, where nothing moves, write `unsafe(...)` around the use or the
  value it is taken from (spec §12.1).
- The same error is reported for a pointer to a union's payload (`match &mut v`) used after
  the union was overwritten, which could read a payload of another type.
- Arguments for `noalias` parameters that overlap now trap (`T0012`) in every build, not
  only under the address sanitizer. Two that are not `mut` may overlap: nothing is written
  through either. An `unsafe fn` is not checked.

## Library

- `collections.arena`: adding a chunk to an `Arena` no longer moves its list of chunks. Its
  `chunks` field is gone.

## Tools

- `axiom audit` checks a program and lists those operations by package, dependencies
  included, with whether each is in `unsafe`. `--all` lists those of `std` and `lib` too;
  `--format=agent-json` prints them as JSON.
- `axiom check <package dir>` no longer fails when the directory has the package's name
  and is in the current directory.
