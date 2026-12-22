## Fixes

- `axiom fmt` on macOS and Windows no longer adds `import "std/C" as C;` to a file that uses
  a name `C` from elsewhere as `C.x`. It took `std/c.ax` for the module `C`, since those file
  systems ignore case. The same went for any name that differs from a module of `std` or
  `lib` only in case.
