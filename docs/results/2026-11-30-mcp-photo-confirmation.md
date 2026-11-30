# Connector photo confirmation

November 30, 2026. Local qualification for LT-MCP-13 and the [shown-proposal rule](../../spec/photoRelayItem.md#a-yes-counts-only-for-the-proposal-the-member-was-just-shown).

The fixture enrolled two fictional adults and used the existing established-match fixture. It called `my_photos` and `photo_request` with a normal Slop OAuth grant and sent signed turns through the loopback backend. PostgreSQL stored the draft, provider receipt, and recipient offer. OTP, photos, and carrier delivery all used local fixtures. No model ran.

| Input | Base `129b47b5` with the regression test | Fix `fc4bb71e` |
| --- | --- | --- |
| Sender replies YES after the provider accepts the prompt | One recipient offer awaits an answer | One recipient offer awaits an answer |
| Sender replies YES while the prompt is waiting for a retry | Recipient offer created before the prompt was shown | Zero recipient offers |
| A delayed YES was received before the provider accepted the prompt | Recipient offer created from the earlier reply | Zero recipient offers |
| Provider accepts the retry, then the sender sends a fresh YES | The earlier consent failure prevents this step from running | One recipient offer awaits an answer |

The retry case also produced a separate collected reply after the prompt entered the queue and before the provider accepted it. The exact prompt became current when the provider accepted it. The test checks that a later signed YES can answer it and that MCP YES is refused. The photo list contains only the approved metadata. The MCP request result contains no photo link. Its existing `texted` status can precede delivery. The test uses the stored provider receipt for delivery evidence. The existing photo relay suite covers the recipient response, photo checks, and bound viewing.

With a disposable loopback PostgreSQL cluster selected by `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR`, run the test process without provider credentials.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner \
  tests/e2e/mcp-photo-confirm.e2e.test.ts \
  tests/e2e/photo-relay.e2e.test.ts \
  packages/network/test/photo-relay.integration.test.ts \
  packages/network/test/photo-take-back-reading.test.ts
```

The two negative cases failed on the base and the timely control passed. All 23 tests passed at the fix revision with zero skips. `node scripts/spec-snapshots.ts --check` verified 284 generated TypeScript and VibeLang artifacts. Staged connector and physical carrier acceptance remain open.

The root TypeScript compiler passed with the pinned Eliza v4 declarations. The exact receipt query passed on disposable PostgreSQL with the non-superuser `network_service` role and the Slop transaction scope. The Cloud delivery adapter maps the first provider receipt ID to the singular ID stored by the outbound queue at acceptance.

The three connector cases now run in their own file. The original photo relay fixture remains available to the Slop photo pages draft. The connector, private storage and held-review revisions `9519bca18`, `5e47c0470` and `383f49f8e` composed into tree `6808e9f26bbc16fc7ded8a5e245a25b762823ef3`. All 77 tests across eight photo files passed on that tree, along with root TypeScript and 284 generated-artifact checks.
