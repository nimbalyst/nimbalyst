# Relay pipe fixtures

Bytes that every implementation of the encrypted relay pipe must reproduce. The TypeScript tests in `packages/runtime/src/sync/hostSession/relay/__tests__/` read these files; the phone implementations are to be checked against the same ones.

**Every key in this folder is a public test value.** None has ever protected anything, and none may be used outside a test. All bytes are lower-case hex unless a file says otherwise.

| File | Holds | Where it came from |
| --- | --- | --- |
| `noiseIkVector.json` | A published handshake for `Noise_IK_25519_AESGCM_SHA256`, with four transport messages and the handshake hash | One entry, unchanged, of `vectors/cacophony.txt` in https://github.com/haskell-cryptography/cacophony. The size and SHA-256 of the whole file it was taken from are in the fixture |
| `handshake.json` | One handshake with this protocol's prologue, and the first ciphertext in each direction | Made once by the TypeScript module after it reproduced `noiseIkVector.json` from both sides, then pinned. The private keys are runs of 32 consecutive byte values |
| `records.json` | A ciphertext for every record type | Made once by the TypeScript record layer, then pinned. The keys are 32 bytes of `0x11` (client to host) and 32 bytes of `0x22` (host to client) |
| `admission.json` | The commitment and the comparison code of a request to join, and three codes a person carries, with their fields | Made once by a separate Python script written from the specification, not by the TypeScript module. No key in it is one anybody has the private half of, except the host's, which is the published vector's |

Only `noiseIkVector.json` comes from outside this repository. `handshake.json` and `records.json` were made by one implementation and no second one has checked them yet; `admission.json` has been made by one and checked by another.

An implementation starts with `noiseIkVector.json`. A mismatch there is in the handshake itself; a mismatch only in `handshake.json` is in the prologue or the payloads.

If a pinned file no longer matches, the wire format changed. Do not regenerate it to make a test pass.
