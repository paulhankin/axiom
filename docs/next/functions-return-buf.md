## Standard library (breaking)

- Functions of `std` and `lib` that return new memory now return it in a `mem.Buf.[T]`, which
  frees it in `deinit`, instead of a `[]mut T` to be given to `mem.free`: `fs.read_file`,
  `str.dup`, `String.take`, `fmt.alloc`, `os.getenv`, `json.stringify`, every `compress`,
  `decompress`, `encode` and `_alloc` function, and so on. Callers need no `unsafe`:

  ```axiom
  // before
  let text = fs.read_file("notes.txt")!;
  defer unsafe(mem.free(text));
  parse(text)!;
  // now
  let mut text = fs.read_file("notes.txt")!;
  defer text.deinit();
  parse(text.items())!;
  ```

  The compiler reports every place to change (`E0412`, `E0463`, `E0708`). To keep a plain
  slice, which the program then frees with `mem.free`, write `fs.read_file(p)!.release()`, or
  `text.take()` for a variable.
- `wrap.free_lines` and `rational.free_terms` take a pointer to the `Buf`:
  `wrap.free_lines(&mut lines)`.
- `mem.Buf` has `dup(s)`, `empty()`, `take()` and `release()`.

## Language

- `v catch …`, `v ?? …` and `v!` move a local variable `v` that holds a `nocopy` value, as
  `return v;` does (spec §5.9). They were `E0708`, so a stored result such as
  `let r = fs.read_file(p);` could not be used.
