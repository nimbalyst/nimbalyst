# Personal sync: the relay

The relay lets a person's own devices, and a machine they control, reach each other when neither can open a connection to the other. Everything between two devices is encrypted end to end before it gets here. The relay forwards frames it can neither read nor alter, and it keeps none of them.

What it does see: which devices are connected and under what names, the public keys of enrolled hosts, which device talks to which, and the size and time of every frame.

## What is in here

- `src/relayRoom.ts`: the room, one for each person. It forwards frames and sleeps between them.
- `src/hostEnrollment.ts`, `src/hostDirectory.ts`: which hosts are enrolled.
- `src/hostCredential.ts`: the challenges and tokens a host proves itself with.
- `src/service.ts`: the socket route and the enrollment endpoints. A service mounts them with `handleRelayRequest`.
- `src/standalone/worker.ts`: the smallest service that does, for one person in their own account.

The wire types and every limit are in `packages/collab-protocol/src/relay.ts`.

## Configuring the standalone worker

`wrangler.jsonc` declares the objects, the rate limits and the plain variables. These are secrets, set in the worker's own configuration. None has a default, and whatever needs a missing one answers 503. Each should be at least 32 random bytes, and all of them different.

| Secret | What it is for |
| --- | --- |
| `RELAY_BEARER_SECRET` | What your devices present to sign in |
| `RELAY_SIGNING_SECRET_A` | Signs the challenges and tokens of hosts |
| `RELAY_SIGNING_SECRET_B` | The second signing slot, only while replacing the first |
| `WORKER_INTERNAL_SECRET` | Marks the worker's own requests to its objects |

To replace the signing secret, set the empty slot, change `RELAY_SIGNING_ACTIVE` to `b` (or back to `a`), and remove the old one after 6 hours, when no token it signed is still good.

To allow a fixed set of hosts and store nothing about them, set `RELAY_FIXED_HOSTS` to a JSON list of `{ hostId, name, signingPublicKey, noisePublicKey }`. Enrolling and removing then answer 405.

## Tests

`npx vitest --run packages/personal-sync/src/__tests__/relayRoom.test.ts` from the repository root, and the other files beside it. They run the real classes in a local worker runtime, over real sockets, and need no account.
