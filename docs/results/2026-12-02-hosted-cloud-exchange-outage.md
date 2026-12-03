# Hosted Cloud exchange failure responses

The hosted Cloud adapter now keeps an unavailable authority separate from a refused sign-in. A signed exchange that receives HTTP 403 with `{"ok":false}` returns the existing refusal. Other unsuccessful HTTP responses go through the existing unavailable path. The adapter still checks the same app binding and delegation proof before it accepts an identity. [Cloud sign-in rule](../../spec/cloudSignIn.md#cloud-must-accept-the-exchange-and-return-a-live-identity)

## Before and after

On develop `b6cd2b9c`, a signed exchange reached a loopback Cloud server, which returned HTTP 503. The normal Network connector callback returned HTTP 403. The current adapter returned these results for the same fixture.

| Signed Cloud exchange response | Network callback |
| --- | ---: |
| HTTP 503 with `{"ok":false}` | 503 |
| HTTP 429 with `{"ok":false}` | 503 |
| HTTP 404 with `{"ok":false}` | 503 |
| HTTP 403 with `{}` | 503 |
| HTTP 403 with `{"ok":false}` | 403 |

Each case removed the pending Cloud cookie, retained the other browser cookie and left the OAuth request unchanged. It issued no authorization code or grant and made no OTP request. The local server verified the Network service signature and exact fresh-person app origin on all five requests. Existing cases also passed the successful return to explicit connector consent and the expired-identity refusal. [Signed fixture](../../packages/mcp/test/cloud-oauth-continuation.integration.test.ts)

## Verification

Node 26.13.0 and Vitest 5.1.0 passed 77 continuation and OAuth tests. PostgreSQL 16.15 ran 19 Cloud phone handoff and OAuth store tests on a disposable loopback cluster. Zero fixture databases remained. Root TypeScript and all 284 generated comparisons passed.

```bash
node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache --maxWorkers=1 --project integration \
  packages/mcp/test/cloud-oauth-continuation.integration.test.ts packages/mcp/test/oauth.test.ts

REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache --maxWorkers=1 --project integration \
  packages/platform/test/cloud-auth.pg.test.ts packages/mcp/test/pg.test.ts

node_modules/.bin/tsc --noEmit -p .
pnpm run spec:check-generated
```

The adapter and fixtures are hand-written. The callback uses the existing generated sign-in rules. The fixtures used a fixed clock and synthetic identities. They made zero model or external-provider requests. The release gate and the returning-account, assistant, and history walkthrough remain open.
