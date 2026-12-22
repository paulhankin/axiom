# Use after free through stored pointers

## Language

- `E0711`, the use of a pointer after the memory it points into was freed or may have moved,
  now follows pointers that were stored (spec §12.1): in a field of a local
  (`let h = Holder.{ view: b }; mem.free(b); h.view[0]`), in a container
  (`v.push(b)!; mem.free(b); v.get(0)[0]`, or a map's key), in a global, and
  through a pointer to a container (`let p = &mut v; let s = v.items(); p.deinit(); s[0]`).
- It also follows pointers from one function to another through a global: a slice of a global
  container used after a call that grows or frees it, and a pointer stored in a global whose
  memory is gone when a function that reads the global is called, or when the function that
  stored it returns. An object made of a pointer (`mem.create(Node.{ view: b })`, or a
  function that returns such a struct) holds it as a field does.
- A pointer given to a function beside what it points into, as in `f(&mut v, v.get_ptr(0))`,
  is that error if `f` may use it after it moves the memory. `s.push_str(s.bytes())` and
  `v.extend(v.items())` are still right: they allow for it.
- Elements of a container whose own memory was freed are followed, all of them
  (`for x in v.items() { unsafe(mem.free(x)); } v.get(0)[0]`) or one
  (`unsafe(mem.free(xs[i])); xs[i][0]`). So are a copy of a field
  (`let d = b.data; b.grow()!; d[0]`), calls of function values, and a global that another
  function left pointing into a global whose memory is then freed.
- Fixed: a function that makes an object of a pointer it is given and frees the object, as
  `Pool.run` does when it fails, was taken to free what the pointer is of, so that a later use
  was wrongly `E0711`.
- To update a program, take the pointer again after the change or stop using it. Where the
  memory is still there, write `unsafe(...)` around the use or the value stored.
- `E0710` and `E0711` now see through calls of a function given as a generic argument
  (`const EQ: fn(T, T) bool`), which they took to do nothing.
