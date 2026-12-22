## Memory safety

- A new warning, `W0714`, reports a value that owns memory or a handle and that some path
  of the function does not release, such as when a later call fails:

  ```axiom
  let mut s = str.String.from(name)!;
  s.push('\n')!;          // W0714: 's' is not released if this fails
  return s;
  ```

  Add `errdefer s.deinit();` after the `let` (or `defer`, where the value is not returned).
  It is on by default and covers the types that are `nocopy` and have a method such as
  `deinit`, `close` or `join`; `--no-warn=W0714` turns it off.
- `mem.forget(x)` takes an owner without releasing it, for memory that something else has now.
- Fixed leaks in `std` and `lib` on paths that end with an error, among them a Direct3D 11
  window device, Direct3D 12 textures and depth buffers, and Markdown link definitions.
