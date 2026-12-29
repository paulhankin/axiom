## Standard library

- `lib/net/websocket`: the fields of `Message` are public, so that other modules
  can read what `recv` returns. `Conn.set_keepalive` pings a silent peer and gives
  up on one that does not answer; `websocket.connect_over` runs the handshake over a
  stream that is already connected.
