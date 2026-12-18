# Agent tests with Vibestack Emulators

The Network was the only place that could run this set of external services.
The shared [provider](https://github.com/lalalune/vibestack-emulators/tree/a80d23bfe91e683e062f49e556e1782c5a04bcae/emulators/thenetwork)
now serves the API, browser sites and synthetic people together. See the
[run instructions](../../test/twins/README.md#run-an-agent-against-the-provider).

## Scope and design

A browser agent and a service client need to see the same action. For example,
a job application in the browser must appear in the API for the same session.
One provider process owns that state. It gives the caller the API, R2 and Cloud
origins. The CLI supplies test credentials. The four Network sites and backend
still run the application code. Simulations that use object references for
clocks, events or people load the same provider package in process.

We considered two alternatives. Assigning each route to an independent server
would require a separate way to share people, messages, fault rules and time.
Keeping a second copy of the implementations in The Network would require
updating the same behavior and capture files in two repositories.

## Active service set

The initial migration covered all 75 contracts at `56812089f`. The Network
then removed eight services and renamed the messaging service in `d8014e61a`.
Its manifest now selects 67 shared contracts. These include all 23 saved
captures. The other 44 have no saved verification. Agents use `/mock/channels`
for SMS, RCS, Telegram and WhatsApp. The shared provider keeps the older
routes available for other consumers. After the domain rename in `893b234ab`,
Hinge, Bumble and Tinder use the `love` service and its website paths.

## Initial migration measurements

The baseline is The Network at `56812089f`. The measurements use the same
`pnpm run spec:emulate audit --json` and `pnpm run spec:emulate status --json`
commands before and after the move, before the service set changed.

| Check | Before | After |
| --- | ---: | ---: |
| Application files scanned | 952 | 952 |
| External services found without an emulator | 0 | 0 |
| Contracts registered | 75 | 75 |
| Services with saved provider captures | 23 | 23 |
| Contracts without saved verification | 52 | 52 |
| Stale contracts | 0 | 0 |
| Bytes in the 23 captures | 10,462,200 | 197,356 |

The original saved responses included personal contact fields and provider
metadata. The shared fixtures retain the original response shapes and the
four Eventbrite listings used by the date test. They replace or remove
unneeded values. The Network hashes the installed fixtures with their service
implementations. New captures stay local until reviewed. This measures
agreement with the historical shapes. It does not establish current live provider behavior.

## Reproduction and initial results

Use Node 26 and pnpm 10.24.0. Install the locked dependencies and start the
development Postgres on port 54339. Use a clean test environment.

```sh
pnpm run mocks:dev --port 0 --seed 42 --json
```

Open the returned catalog. Each of the 25 paths served an HTML document with
HTTP status 200 and no redirects. Stop the provider before the following runs.

```sh
pnpm run typecheck:root
pnpm run sim:full --quick --seed 1 --json /tmp/network-emu-simulation-result.json
pnpm run test:browser-agents --maxWorkers=1
REQUIRE_PG=1 pnpm exec vitest run --project e2e tests/e2e/full-local-emulation.e2e.test.ts --maxWorkers=1
REQUIRE_PG=1 pnpm exec vitest run --project integration test/twins/provider/ test/twins/contract.test.ts packages/platform/test/event-date-only.integration.test.ts scripts/emulate-dev.test.ts apps/observatory/test/emulate-control-plane.integration.test.ts packages/sim/test/full-app-traffic.integration.test.ts --maxWorkers=2 --no-isolate --testTimeout=180000 --hookTimeout=300000
```

The root type check passed. The initial integration run passed 294 checks in
61 files. After the namespace and signature changes, 293 passed and the
live clock stack test exceeded the 180-second limit. All four cases in its
file passed on a separate run with a longer timeout.

```sh
REQUIRE_PG=1 pnpm exec vitest run --project integration scripts/emulate-dev.test.ts --maxWorkers=1 --testTimeout=600000 --hookTimeout=600000
```

The six browser suites passed 19 checks. All three local stack checks passed with
the default timeouts. The provider repository passed 30 checks across its
registry, Network process and saved captures. Use `pnpm exec vitest run test/thenetwork.test.ts test/thenetwork-captures.test.ts test/registry.test.vibe --maxWorkers=1 --testTimeout=90000` there.

The quick simulation ran for 14 simulated days in New York with seed 1.
All 34 blocking checks passed. It exercised 33 services with 996 local HTTP
requests. The network guard blocked the deliberate external probe. The run
recorded zero external leaks, canary leaks or STOP violations. The reviewer
was simulated. The 69 Surplus requests and one fallback request went to the
local emulator. The run digest was `79f08618bc154061`.

The browser driver uses Playwright 1.65.0 and Chromium. Its hand-written
journeys use seeds 101, 202, 303, 404, 505 and 606. The local stack uses seed 7.
It checks a separate process, the four sites' challenge script and policy,
an outreach journey, phone verification and an underage refusal. An earlier
run found that cached pages could reference the previous emulator port.
The stack now checks the active widget URL and site key before reusing a page.
A separate Chromium 158.0.8127.18 run on Friends loaded the local widget on
`/phone`, submitted its token and got HTTP 200 from `/api/auth/otp/start`.
The local Twilio service recorded a synthetic code. The browser made no
external requests. Peon used Cloud sign-in in the same configuration.

The shared provider checks 27 routes against 23 saved captures with seed 42.
The Network also checks the standalone service implementations where available.
The simulated people and responses are generated from fixtures. These are
deterministic contract and integration checks. No live model calls, customer
data, production delivery or statistical quality comparisons were used.
