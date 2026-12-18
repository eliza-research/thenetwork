# Test agents against external services

The Network runs its backend, MCP, four app sites and Postgres locally.
[Vibestack Emulators](https://github.com/lalalune/vibestack-emulators/tree/a80d23bfe91e683e062f49e556e1782c5a04bcae/emulators/thenetwork)
supplies all 67 registered service contracts, the browser sites and the simulated population.
Keep provider implementations, captures and routes in that repository. This repository
owns the integration tests in `test/twins/provider` and the application journeys in `tests/e2e`.
The root dev dependency pins the provider to a Git commit. A frozen install also links
the existing Vibestack toolkit in `tools/vibestack`. No sibling checkout is required.

## Run an agent against the provider

```bash
pnpm install --frozen-lockfile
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
For example, join the origin with `/web/linkedin/jobs`, `/web/events/luma`,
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
pnpm exec vitest run --project integration test/twins/provider/emulate-parity.test.ts test/twins/contract.test.ts packages/platform/test/event-date-only.integration.test.ts
```

The shared package owns the minimized provider captures under `captures/<service>`
and the route list in `capture-routes.json`. The Network manifest points to the
installed files. The replay checks use saved shapes on loopback. They do not
contact live providers. The 44 services without captures remain unverified.

Keep new captures local until you check their headers, URLs and bodies for secrets and
personal data. The default `spec:emulate capture` output directory is ignored by Git.
Update the sanitized fixtures and routes in the shared repository, run its Network
contract tests and regenerate its manifest. Pin that revision in this repository,
install it, and replay the saved contracts before updating verified hashes.
Do not edit the installed package.
