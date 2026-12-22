# Memory lost when an allocation fails

- `String.take` frees the contents if it fails, and leaves the String empty. It used
  to keep them, so `return s.take();` lost them.
- These no longer lose memory when an allocation fails part way: `brotli.compress`,
  WebP decoding, PDF pages and fonts, opening a damaged PDF file, and Markdown with
  reference links.
- A Metal overlay whose texture cannot be made releases its pipeline.
