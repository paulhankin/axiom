## Language (breaking)

- Using a generic function that copies its elements with a `nocopy` type is now an error
  (`E0708`, spec §5.9): `v.get(0)` on a `Vec.[String]` gave a second `String` that owned the
  same memory, which freeing both would free twice. So are `Vec.last`, `Vec.extend`,
  `Map.get`, `Deque.front`, `Deque.get`, `mem.dup`, sorting, and `@mem_copy` between slices of
  a `nocopy` type. `pop`, `remove`, `swap_remove`, `insert`, `take` and `Channel.recv` move
  the element and work as before.

  To update a program, use the element where it is: `v.get_ptr(i)`, or `v.items()[i].field`.
  In a generic function of your own that moves a value out of a place, write `unsafe(...)`
  around the read. `axiom audit` lists those as `move`.
