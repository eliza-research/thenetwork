# Test agents against external services

The Network runs its backend, MCP, four sites and Postgres locally. The
[shared Vibestack provider](https://github.com/lalalune/vibestack-emulators/tree/37250b3134e11be037369b76d60981ce2838431e/emulators/thenetwork)
supplies the API, browser sites and synthetic people for the 67 services in
[our manifest](emulators/manifest.json). Each session shares state across the
browser and API. A job application submitted in the browser appears in the API
for the same session.

Keep service implementations, captures, routes and standalone provider tests in the provider repository. The consumer runs that test suite against the pinned dependency.
The Network owns the [integration tests](provider/) and
[application journeys](../e2e/). The [root package](../../../package.json)
pins `@vibestack/thenetwork` to a Git commit. Run the commands below from
the repository root with Node 26 and pnpm 10.24.0.

## Run an agent against the provider

```bash
pnpm install --frozen-lockfile
pnpm run spec:setup
pnpm run mocks:dev --port 4900 --seed 42 --json
```

Read the JSON line from the provider. Give the agent the returned `env` map in a clean
test environment. The map has synthetic credentials and the three loopback origins.
If you start a separate Network platform, also set `NETWORK_CLOUD_AUTH_SITE_ORIGIN`
to your app's loopback origin. The local stack commands set this for you.
The CLI uses wall time for Cloud and R2 signatures. Programmatic tests can set
`startMs` for a fixed clock.
Use `--port 0` for an available port. Open the returned `catalog` URL
(`/_mock/catalog`) for the API paths and 25 website entry points.
Use the origin with `/web/linkedin/jobs`, `/web/events/luma`,
`/web/love/hinge/discover`, `/web/exchange/craigslist` or `/gmail`.
Use the same `x-vibestack-namespace` header or `vibestack-ns` cookie for the browser and API.
Inspect `GET /__control/requests` and send `POST /__control/reset` with that namespace
between journeys. Stop the server with Ctrl+C.

`pnpm run test:browser-agents` starts a separate provider process for each suite.
`pnpm run dev:emulate` starts one for the entire local stack. Both paths use
the emulator's network guards. Observatory game mode connects to that provider
when given its URL, or starts its own provider process. External clients need their own egress controls.
The simulation harnesses that need clock objects and event listeners use the same
package in process. The server still exposes real HTTP endpoints. For TLS tests,
use `startMockServices({ tls: true })`.

## Check the contracts

```bash
pnpm run spec:emulate audit --json
pnpm run spec:emulate status --json
pnpm exec vitest run --project integration packages/test/emulation/provider/emulate-parity.test.ts packages/test/emulation/contract.test.ts packages/platform/test/event-date-only.integration.test.ts
```

The shared package owns the minimized provider captures under `captures/<service>`
and the route list in `capture-routes.json`. The [Network manifest](emulators/manifest.json)
points to the installed files. The replay checks use saved shapes on loopback. They do not
contact live providers. The 44 services without captures remain unverified.

Keep new captures local until you check their headers, URLs and bodies for secrets and
personal data. The default `spec:emulate capture` output directory is ignored by Git.
Update the sanitized fixtures and routes in the shared repository, run its Network
contract tests and regenerate its manifest. Pin that revision in this repository,
install it, and replay the saved contracts before updating verified hashes.
Do not edit the installed package.

## Migration results from December 17, 2026

The team chose one provider process to keep messages, fault rules, simulated
people and the clock consistent. Separate servers for each route would need
another mechanism to share state. Maintaining a local copy of every service
would require updating the same behavior and fixtures in two repositories.

The initial comparison at `56812089f` covered 75 contracts. The active manifest
selects 67 contracts after the service changes in `d8014e61a`. All 23 saved
captures remain in use. Agents use `/mock/channels` for SMS, RCS, Telegram and
WhatsApp. After the domain rename in `893b234ab`, Hinge, Bumble and Tinder use
the `love` service and its website paths.

The table compares the original migration runs of
`pnpm run spec:emulate audit --json` and `pnpm run spec:emulate status --json`
before the service set changed.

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

### Reproduce the checks in the current workspace

After setup, start the development Postgres on port 54339. Use a clean
test environment. The results below describe the initial migration runs.
The commands use the current workspace paths.

```sh
pnpm run mocks:dev --port 0 --seed 42 --json
```

Open the returned catalog. Each of the 25 paths served an HTML document with
HTTP status 200 and no redirects. Stop the provider before the following runs.

```sh
pnpm run typecheck:root
pnpm run sim:full --quick --seed 1 --json /tmp/network-emu-simulation-result.json
pnpm run test:browser-agents --maxWorkers=1
REQUIRE_PG=1 pnpm exec vitest run --project e2e packages/test/e2e/full-local-emulation.e2e.test.ts --maxWorkers=1
REQUIRE_PG=1 pnpm exec vitest run --project integration packages/test/emulation/provider/ packages/test/emulation/contract.test.ts packages/platform/test/event-date-only.integration.test.ts packages/test/emulation/emulate-dev.test.ts apps/observatory/test/emulate-control-plane.integration.test.ts packages/sim/test/full-app-traffic.integration.test.ts --maxWorkers=2 --no-isolate --testTimeout=180000 --hookTimeout=300000
```

The root type check passed. The initial integration run passed 294 checks in
61 files. After the namespace and signature changes, 293 passed and the
live clock stack test exceeded the 180-second limit. All four cases in its
file passed on a separate run with a longer timeout.

```sh
REQUIRE_PG=1 pnpm exec vitest run --project integration packages/test/emulation/emulate-dev.test.ts --maxWorkers=1 --testTimeout=600000 --hookTimeout=600000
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
A separate Chromium 158.0.8127.18 run on friends.help loaded the local widget on
`/phone`, submitted its token and got HTTP 200 from `/api/auth/otp/start`.
The local Twilio service recorded a synthetic code. The browser made no
external requests. peon.biz used Cloud sign-in in the same configuration.

The shared provider checks 27 routes against 23 saved captures with seed 42.
The Network also checks the standalone service implementations where available.
The simulated people and responses are generated from fixtures. These are
deterministic contract and integration checks. No live model calls, customer
data, production delivery or statistical quality comparisons were used.
