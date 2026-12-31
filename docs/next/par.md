# `std/par`: work on many cores

`std/par` runs a function for every element of a slice, on all the processor's cores:

```axiom
struct Saxpy { a: f32, x: []f32 }

fn saxpy(c: *Saxpy, i: usize, y: *mut f32) void {
    y.* += c.a * c.x[i];
}

let mut dev = par.best();
defer dev.deinit();
let c = Saxpy.{ a: 2.0, x: xs };
par.each.[Saxpy, f32, saxpy](&mut dev, &c, ys)!;
```

- `each` computes a slice element by element, `each_chunk` some elements at a time, and `reduce` combines `n`
  values into one. The results are the same on any number of threads, floating-point sums included.
- No locks or `unsafe` are needed: a kernel only reads its context and only writes its own element, and an
  output that overlaps what the context points into is `error.Overlap`.
- The functions are checked to be fit for a GPU as well (spec §12.11): they may not allocate, do I/O, use
  mutable globals, call C or function values, or call themselves (`E0832`). A native program has each
  kernel's code for NVIDIA GPUs (PTX) in it.
- `par.gpu()` is the machine's first NVIDIA GPU, or `error.NoGpu`, on Linux and Windows. It needs NVIDIA's
  driver and nothing else, and programs that use it still start without one. It has been tested only with a
  stand-in for the driver, not on a real GPU, so `par.best()` is still the processor's threads.
- A `par.Buf` keeps data on the device between kernels, so a GPU doesn't copy it each time:
  `par.Buf.[f32].copy_of(&mut dev, xs)!`, then `x.view()` in a context, `y.out()` as an output, and
  `y.read(&mut dev, 0, ys)!` to get the results. The device owns the memory: using a `Buf` after it is
  freed, or with another device, is `error.NoBuf`.
- `par.emulator()` is a slow, pretend GPU for tests. It runs the GPU code on the processor, so a test can
  compare a kernel's results there with the processor's.
