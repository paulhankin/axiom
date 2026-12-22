## Language (breaking)

- A local variable that holds a `nocopy` value can now be moved by `let b = a;`, `dst = a;`, as a
  by-value argument `f(a)` and as the fallback of `catch` and `??` (spec §5.9). These were `E0708`.
- A `defer` or `errdefer` that would use a local after it was moved is now an error (`E0709`):

  ```axiom
  let mut b = mem.Buf.[u8].init(n)!;
  defer b.deinit();
  return b;            // E0709: the caller would get freed memory
  ```

  Write `errdefer` for a value that is returned, and make the calls that can fail before the
  value is moved. This was accepted, and freed the memory twice or while it was in use.
- A pointer or slice that came from a local cannot be used after the local was moved (`E0711`).

## Standard library (breaking)

- The types of `std` and `lib` that own memory or a handle, and release it in `deinit`, `close`
  or `free`, are now `nocopy`: `log.Logger`, `audio.Sound`, `font.Font`, `tz.Zone`,
  `x509` keys and certificates, the graphics devices and their buffers, and so on. A copy could
  be released twice. Pass a pointer, or move the variable.
- `d3d11.Device.set_shaders`, `set_layout` and `set_compute` take pointers.
- `mem.Buf.take` under a `defer b.deinit();` no longer gives a false `E0711`.
