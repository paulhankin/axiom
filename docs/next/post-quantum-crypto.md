## Standard library

- `lib/net/tls` key exchange now resists a quantum computer by default. TLS 1.3
  clients and servers support the hybrid groups X25519MLKEM768 (ML-KEM-768 with X25519)
  and SecP384r1MLKEM1024 (ML-KEM-1024 with P-384), and P-384 too, where TLS 1.3 had only
  X25519 and P-256.
  - **Clients** offer X25519MLKEM768, SecP384r1MLKEM1024, X25519, P-384 and P-256, in
    that order, with shares for X25519MLKEM768 and X25519. The first hello no longer has
    a P-256 share: a server that wants P-256 asks for it, at the cost of a round trip.
  - **Servers** take the client's share they like best: the hybrids, then P-384, X25519
    and P-256. With no share they support, they ask for the best group the client lists.
  - **New:** `ClientConfig.groups` chooses the groups to offer (e.g. only
    `GROUP_SECP384R1_MLKEM1024` and `GROUP_P384`), `Conn.group()` tells which one a
    handshake used, and the `GROUP_` constants are public.
- New `lib/crypto/mlkem`: ML-KEM-512, -768 and -1024 (FIPS 203), checked against NIST's
  test vectors.
- New `lib/crypto/mldsa`: ML-DSA-44, -65 and -87 signatures (FIPS 204), checked against
  NIST's test vectors. `lib/crypto/x509` reads ML-DSA public keys, private keys (seed,
  expanded or both, checked for consistency) and certificate signatures (RFC 9881), and
  `lib/net/tls` signs and checks TLS 1.3 handshakes with ML-DSA certificates
  (`mldsa44`, `mldsa65`, `mldsa87`). `x509.PrivateKey` has a new `MlDsa` case, so a
  `match` on it needs an arm for it; `PrivateKey.kind()` is new.
- `lib/encoding/jwt` signs and verifies with ML-DSA: `Alg.ML_DSA_44`, `ML_DSA_65` and
  `ML_DSA_87` ("ML-DSA-44" and so on, from the IETF draft for ML-DSA in JOSE, which may
  still change), with an ML-DSA key from `lib/crypto/x509`. A `match` on `jwt.Alg` needs
  arms for them.
