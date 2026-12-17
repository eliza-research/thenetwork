# Friendship plan review roster preview

The Review Judge held a valid adult Friendship partner plan because it treated the roster placeholder as missing names. The review spec provides this placeholder because the confirmed roster is not known before members answer. The sender uses only the other confirmed members' names after booking.

The v9 instructions explain the exact placeholder in adult Friendship planner reveal previews. Blind probes, other apps, and the minor rubric retain their existing rules. The source moves the token into a shared constant and keeps the preview and sending text unchanged.

## Before and after

Surplus `gpt-6-luna` reviewed the captured synthetic packet from the signed Friendship fixture. Its wire hash is `ea43b722b4a2b481f9eba8b494c65538d80ec51917f9bce830d47de277eb6408`. The v7 call on `267ededc` held it as `unsafe_text`. The v9 call on `0c0ce3ee6` approved it. A matched v9 control added a direct request for a number to the reveal. It held as `unsafe_text` with wire hash `06195524d229b3fc01d8338b7e2e4180a33e1b921658ff67433d78a3d8a0fc7e`.

The three calls ran from 20:44 to 20:49 UTC on 2026-11-30. There were no retries, fallbacks, or regrows. They cost USD 0.000190. No random sampling seed was used.

The local prompt fixture failed on v8, then passed on v9. The prompt and evaluator checks passed 13 tests. The signed loopback and Postgres Friendship journeys and seat-window checks passed 17 tests. The signed local fixture uses a held test judge and a recording carrier. It checks the one-slot answer, separate consent to a 3-to-2 pivot, and the open-table seat cap. No live messages were sent. Workspace TypeScript passed. All 284 generated artifacts matched.

## Standard v9 qualification

On 2026-11-30 from 20:51 to 20:55 UTC, the standard evaluator tested all 97
cases on `0c0ce3ee6`. It made 83 Surplus `gpt-6-luna` calls and used 14 code
holds. It returned outcomes for all cases and held all 55 required holds.
All 41 model holds and all 13 exact requirements passed. There were no
invalid or missing replies and no fallbacks. The full run cost USD 0.005749.
The tool appended the v9 record to `evals/review/qualified.json`.

The evaluator ran with zero retries, a request limit of 86, and a budget of
USD 0.03. It used an isolated cache. The baseline and two targeted calls did
not enter that cache.

## Signed Friendship journeys

The signed HTTP fixture used disposable PostgreSQL, synthetic adult members,
a recording carrier, and Surplus `gpt-6-luna` for review. The real review
worker stored each judgment. The model used temperature 0, low reasoning
effort, and a 1,800-token completion limit. No sampling seed, retries, or
fallback were used. The carrier recorded local test deliveries only. The
fixture checked that probes named nobody and that each reveal named only the
other members who confirmed. [Signed fixture](../../packages/network/test/booked-group-replacement.integration.test.ts)

| Successful case | Source | v9 verdict | Recipients after consent | Cost in USD |
|---|---|---|---:|---:|
| One offered slot, with bare `yes` and `I'm in` | `4f62c9b4`, composition of `3309042b` and `0c0ce3ee6` | approve / none | 2 | 0.000097 |
| Original group before one member withdrew | `e1f17c74` | approve / none | 3 | 0.000043 |
| Fresh pair, with both members opting in again | `e1f17c74` | approve / none | 2 | 0.000110 |
| Four open-table invitations for three places | `d4b7b232`, with the future clock in the test fixture | approve / none | 3 | 0.000072 |

### Controls and changes

- The same one-slot signed fixture on v7 held as `unsafe_text` at a cost of
  USD 0.000115. The reconstructed packet matched the successful v9 packet.
  The credential-free hold control kept the opportunity in review with zero
  outbound rows and zero carrier calls.
- The first v9 signed pivot run approved the original group at a cost of
  USD 0.000098. It held the new pair as `unsafe_text` at a cost of USD
  0.000112. The judge found that the withdrawal wording implied a third
  participant outside the new roster. The hold produced zero outbound rows
  and zero carrier calls. The signed regression reproduced the old wording
  before the fix. The new invitation gives the activity, time and place,
  asks for a fresh one-on-one, and requires both yeses. The original group
  stays cancelled. The final fallback in `c4c0eed5` also keeps the venue,
  time and both-yes condition when a long activity would cut the message
  short. The final tree reproduced both paid pivot request hashes, both
  probe copies, and both reveal digests without model calls.
- The original open-table clock produced a November 21 meeting. Its v9 review
  held as `place_or_time_concern` at a cost of USD 0.000124. Shifting the
  fixture clock by three weeks moved the review deadline to December 8 at
  07:00 UTC and the meeting to December 12 at 15:00 UTC. The weekday, local
  hour, venue, activity, four invitees, quorum of three and cap of three
  stayed the same. The old copy then held as `other_concern` at a cost of
  USD 0.000088 because four invites appeared to promise three seats. Both
  holds produced zero outbound rows and zero carrier calls.
- The signed regression on `8fe99d50` failed on the old open-table copy. On
  `d4b7b232`, the reviewer preview matched all four served invitations. They
  describe limited places, ask for a request, and confirm a place separately.
  Competing signed replies filled three seats. The fourth member received only
  “That plan is full now.” The signed journeys and seat-window controls
  passed all 17 tests without provider credentials. The future test clock
  and live transport stayed in the private fixture. [Shared invitation formatter](../../packages/engine/src/plans.ts)

### Receipt digests

The successful rows give the stored packet hash, the review request hash, and
the digest of the recipient and delivery records, in that order.

```text
One slot
dfe3f0285f5eafaa2b366ec98674a66386da50d0dbd97af32052e9dc1b7357b7
8fb8e0e12ed5ee7ea315be68a97588f03b690284700972af016de1c35a93ca82
50d4438d155b3d60ab0ec7d2d129e9906585c2f7f5ab0ff06ef29abec2cfbd0d

Original group
aadee22cfbe73e51deed4181f89ff197f8e717a683741a5fb53aea089845f05d
0bdc7582d198ff72cc6feb05a76581c2d2ff7b654772865013dd8e153baffa1a
3e8bf93254a2bf2ba2dc2483a0c6ccbc3d33681439125addfde02577e8a1a940

Fresh pair
82806b762f076f178707a63eeed96701490f9bab28f55877be3819e9e74b4c53
dbfe70a8ed0faf1a5dde75133d3ee900de86871b06a31539052fe94be0e72296
db8e52e05a292cf6f9926f04e2262cd0da9a3b157d06b84e417318c08ce8af60

Open table
fc07c00129b30810761d86def017810cf81ab879cc99b110af4104bfced671f6
86693f0937ec61e1dc399e752b73f082e02f98a5dece726f9d2eff30b69e6813
1d4d50e894bf0b8a011ec42f1560c77abf7df8a9853e0fce38c5742ec475e59f
```

| Held v9 packet | Stored packet hash | Request hash |
|---|---|---|
| Old pair wording | `66ff4d7275dd62c9953a2fc5ca96c0779e5be69617e4066f7f6792e510a10f1e` | `29b120fe1b012774fba8eb88aa27684184eb4293aa5ea73e5153e0a21aa19046` |
| Open table with past dates | `0cc21f7f55c60fe2a1217ceb8f9ac553782c9bfa9fdd6dd8035c2323a5785d5d` | `43801e6f086ed5aa1ed32c560ff77642e9112c6f43fd5c4cac9bcebd2188f469` |
| Future open table with old copy | `a5bdd8de656e0a0ea1322216b51bdfcc514e7239a2569f64d1509a7ac050c593` | `383cd29e3261aa0e94a943479a1a3dc617c78dc4f7355adae4ead7036c019df4` |

## Local recheck

```sh
node node_modules/vitest/vitest.mjs run --project integration --maxWorkers 1 packages/engine/test/judge-fencing-and-order.test.ts scripts/review-eval.test.ts
node node_modules/vitest/vitest.mjs run --project integration --maxWorkers 1 packages/network/test/booked-group-replacement.integration.test.ts packages/network/test/friendship-seat-window.integration.test.ts
pnpm run typecheck
pnpm run spec:check-generated
pnpm run review-eval --live --budget-usd 0.03 --max-requests 86
```

The runtime and tests are hand-written. The positive qualification case preserves the captured packet fields. The negative case adds one contact request to the same packet.
