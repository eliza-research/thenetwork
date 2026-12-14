# Test policy

**Founder decision:** "delete any unit tests and smoke tests, e2e and integration are fine and good". This replaces the 2026-10-08 "simulations only" policy (cleanup merged at b2bb4d6, base 16cde70), which deleted every test except the security suite of that time.

The validation layer is now:

| Layer | Command | What it is |
|---|---|---|
| Simulations | `pnpm run sim` | Every simulation block with its gates on pinned seeds (offline, no LLM). The safety, ops, pipeline and audit blocks also use the dev Postgres; CI's sim job has one and fails when they skip. |
| Integration | `pnpm run test:integration` | Tests against real Postgres, real HTTP servers, several packages together or the full service. Includes the security suite (`pnpm run security` runs that subset alone). |
| E2E | `pnpm run test:e2e` | `tests/e2e`: the platform, notify, connector signup, Cloud sign-in join, invitations, phone change, agent profile, auth feedback and photo upload links, driven from the outside through the running service. |
| Conformance | `pnpm run spec:conformance <module>` | A driver in `test/drivers/<module>.ts` runs the application's own entry point against the spec module's journeys, counterexamples and random walks ([SPEC.md](../SPEC.md#conformance)). |

The integration and e2e suites need the dev Postgres (`node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts up`, port 54339; `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR` select another cluster). Each test process uses databases of its own (`network_test_<pid>`, `platform_test_<pid>_*`, `mcp_test_<pid>`) and drops them afterwards. Sends are dry-run and OTP providers are fakes. CI runs both suites in the `integration` job with a Postgres service and `REQUIRE_PG=1`, so no Postgres suite can skip silently.

The CI tiers (`scripts/ci-plan.ts` selects them; run everything on a branch with `gh workflow run ci.yml --ref <branch>`):

| Event | `ci.yml` runs |
|---|---|
| Pull request into develop | `fast` (typecheck, Eliza pin and contract parity, design check, component stories, UI lint, plugin packages, the sites production build, the offline workerd router) and the integration, e2e and story QA tests that the change reaches (`vitest --changed`, two shards). A change to an input the module graph cannot see (`scripts/ci-triggers.ts`: JSON, SQL, VibeLang, Python, HTML, CSS, YAML, workflows, Markdown that builds or tests read, and the entry points tests start as processes) runs those suites whole, in four shards. The simulations and the matching packs run after the merge, on the push to develop. A draft runs `fast` only. A change only under `docs/` (except `docs/marketing/`), `research/`, `.agents/`, `.claude/` or to root Markdown files runs only the plan and the retired-domain check. |
| Push to develop | `fast`, the integration, e2e and story QA tests reached by every commit since the head of the last develop run that started (`vitest --changed`, two shards, or all four with the same whole-suite triggers), the simulations and the four matching packs. Commits pushed straight to develop get no pull request run, so this is where their tests first run. A newer push replaces a waiting run, so one run covers every commit since the last one that started. Documentation-only pushes skip CI. |
| Every four hours on develop, push to main, pull request into main, dispatch | Everything: `fast`, the integration, e2e and story QA suites in four shards, the simulations (Postgres, `REQUIRE_PG=1`) and the four matching packs across five parallel matrix jobs (`slop` split into `slop-core` and `slop-hard`). |

The `ci` job passes when every selected job passes. CI saves the pnpm store, Eliza checkout, TypeScript and Playwright caches only from pushes and scheduled runs. `vibespec.yml` runs `pnpm run spec:check-generated` and `pnpm run spec:explore` for changes to specs, generated code, the toolkit and the sites. Its `full-check` job (`pnpm run check --frozen`: the spec check, the Dafny proofs and every conformance journey under `test/drivers`, with Postgres) runs on those pushes, which save the formal results that pull requests restore, on pull requests that also change the code and schemas the journeys exercise, and each night with `--nightly`. Review items that wait for the owner's `pnpm accept` are listed in that job's summary and do not fail it once every other stage passes and every story has rules and Quint; any other failing stage fails it (`scripts/check-verdict.ts`). `deploy-sites.yml` builds and deploys only from main. `quint.yml` checks the affected whole-flow models; `quint-models.yml` checks every whole-flow model on demand and weekly; a violated invariant or an unreached witness fails it.

**No unit tests and no smoke tests.** A unit test checks one function with fakes. A smoke test checks that something starts or answers, or calls a live provider. Do not add either. A bug fix adds a sim gate, a scenario, a corpus row in `evals/`, or an integration or e2e case that fails before the fix.

`deploy/smoke.ts` is the post-deploy check that `deploy-sites.yml` runs against the deployed sites. It is a deploy step, not a test file, and it stays.

## Classification of the tests deleted between 16cde70 and main

### E2E: restored

| File | What it checks |
|---|---|
| `tests/e2e/harness.ts` | Helper: starts the stack, signs in, joins on the web and connects an MCP client. Its Blooio import moved to `packages/blooio`. |
| `tests/e2e/platform.e2e.test.ts` | The site, `/SKILL.md`, the router's signed app, a join with a texted code and home corrections, through the running stack |
| `tests/e2e/notify.e2e.test.ts` | The member's inbox through the assistant: one app only, assistant links, the SMS handoff and signed shared texts |

### Integration: restored

| File | Why integration |
|---|---|
| `deploy/router.test.ts` | The site router with the platform's proxy signature, and the built Pages `_worker.js` |
| `packages/mcp/test/mcp.test.ts` | The MCP server over Streamable HTTP on the real platform |
| `packages/mcp/test/pg.test.ts` | The OAuth flow on Postgres |
| `packages/mcp/test/updates.test.ts` | `get_updates` and the assistant signals through the server |
| `packages/network/test/service.test.ts` | The production service on Postgres |
| `packages/network/test/service-apps.test.ts` | The service with several apps, the public API mounted on it |
| `packages/network/test/service-platform.test.ts` | The service as the platform's channel and backend (RLS role, consent ledger, boot checks) |
| `packages/network/test/service-safety.test.ts` | Reports, holds, bans and private photos through the service |
| `packages/network/test/crossapp.test.ts` | Two apps on one service and one database (cross-app leak, blocks) |
| `packages/network/test/store.test.ts` | State persistence: restart from stored state in the NYC world, `PgStore`, the tick lock |
| `packages/notify/test/store-contract.test.ts` | The notify store contract on memory and Postgres |
| `packages/notify/test/wiring.test.ts` | The Notifier on the real blooio outbound queue |
| `apps/observatory/test/apps.test.ts` | The console for four apps on a running server and Postgres (RLS read login) |
| `apps/observatory/test/consent.test.ts` | Game mode with Postgres parity |
| `apps/observatory/test/migrations.test.ts` | The console roles on a real database |
| `apps/observatory/test/real.test.ts` | Real mode against Postgres |
| `apps/observatory/test/real-console.test.ts` | Admin-console data read back from Postgres |
| `apps/observatory/test/real-fixes.test.ts` | Real mode read paths on Postgres, with a running server |
| `apps/observatory/test/real-service.test.ts` | Real mode acting through the network service's staff API |
| `apps/observatory/test/server.test.ts` | HTTP and WebSocket API in both modes |
| `apps/observatory/test/staff.test.ts` | Staff access on the server, Postgres audit |
| `apps/observatory/test/staff-apps.test.ts` | Per-role, per-app access on a running server |
| `packages/platform/test/api.test.ts` | The public API end to end, on memory and Postgres |
| `packages/platform/test/photos.test.ts` | Private photos through the public API |
| `packages/platform/test/proxy.test.ts` | Router signing, a local HTTP server and the public API |
| `sites/test/contract.test.ts` | The sites' API client against the real platform API |
| `sites/test/sites.test.ts` | The four built sites against the platform registry, plus the dev proxy server |

Helper of the integration files: `packages/network/test/mini.ts` (`START`, the small world).

### Integration: the backend's operations

| File | What it checks |
|---|---|
| `deploy/backend/ops-precision.integration.test.ts` | The 7-day shadow precision counts only staff decisions on engine proposals; the review judge counts come from the stored review events, and `review_judge_down` and `review_judge_rate` start at their thresholds |
| `deploy/backend/ops-turn-watch.integration.test.ts` | Signed shared-line turns over HTTP: unconfirmed replies, unresolved turns and unknown deliveries alert once each, a possible STOP first and bad, with counts only; an erased turn that was handled first raises no alert |
| `deploy/backend/ops-catalog.integration.test.ts` | The public event catalog alert starts after a day and one retry hour without a successful scan, and the next scan resolves it |
| `deploy/backend/selection-delivery.integration.test.ts` | Through `createBackend` on Postgres: a selected pair waits in review with nobody contacted, and a staff approval of the held item leads the tick to a dry-run delivery to the pair |

The security suite is part of the integration suite. `pnpm run security` runs it alone (the file list is in `package.json`). The 13 files below also appear in AGENTS.md.

| File | What it checks |
|---|---|
| `packages/platform/test/db.test.ts` | Platform row-level security and composite keys on Postgres |
| `packages/platform/test/api-security.test.ts` | CSRF, enumeration limits and abuse limits on the public API |
| `packages/platform/test/proxy.test.ts` | The trusted proxy: the router's signed client IP and host, under 60 s old |
| `packages/platform/test/cloud-auth.pg.test.ts` | Eliza Cloud phone sign-in through the signed site router and platform sessions |
| `packages/platform/test/notify-retention.pg.test.ts` | Account erasure and Notify retention |
| `packages/platform/test/meetup-venues-external.pg.test.ts` | Venue/external-event/matchmaker constraints, cross-app holds, `is_suppressed_phone_hash` bridge, and fail-closed `slop`-only RLS |
| `packages/mcp/test/oauth.test.ts` | MCP OAuth with PKCE |
| `packages/mcp/test/pg.test.ts` | MCP OAuth on Postgres |
| `deploy/backend/backend.test.ts` | The backend's "two logins" row-level security check |
| `deploy/router.test.ts` | The site router strips client-sent proxy headers and signs its own |
| `packages/network/test/shared-agent.integration.test.ts` | Signed `/internal/turn` calls: replay, isolation between people, STOP, deletion |
| `apps/observatory/test/staff.test.ts` | Staff roles, Cloudflare Access, the per-member PII reveal and the audit log |
| `packages/corporation/test/corp-security.test.ts` | Age evidence, private data, erasure, payment and compute limits, and change approval across the eight corporation engines |

Helpers: `packages/platform/test/pg.ts`, `packages/mcp/test/harness.ts`, `apps/observatory/test/pg.ts`.

The slop.date path gate is `packages/network/test/slop-date-path.integration.test.ts`: join by text, onboarding, review approval, a yes from both people, the booked date, the check-in, a report that reaches the safety queue, and the pair kept apart.

The original 2026-10-08 integration run against a private Postgres 16 cluster recorded 413 pass, 0 fail, and 0 skip across 31 files (about 5.5 minutes). The e2e run recorded 27 pass and 0 fail.

#### Fixes against current main

- `prototypes/messaging-blooio` is now `packages/blooio`: `signBlooioPayload` and `SendRequest` are imported from `packages/blooio/src` (service tests, crossapp, the e2e harness).
- `packages/judge` is gone: `store.test.ts` takes `RunRecord` from `@thenetwork/core` (`core/runlog.ts`) and `computeMetrics` from `@thenetwork/sim` (`sim/src/judge`).
- `notify/test/wiring.test.ts`: the prototype's `SimBus`, gateway and keyword ledger were deleted, so the test builds the real `OutboundQueue` and `ConsentLedger` with a recording `sim` adapter.
- `tests/**/*.ts` is added to the root `tsconfig.json`, so the e2e files are typechecked.
- Nothing restored needed `packages/sim/src/apps` (formerly `packages/worlds`) or the keyword table in `core/replies.ts` directly.

### Dropped from restored files (covers removed functionality)

- `notify/test/wiring.test.ts`, the "connector bridge" case: `connectorInbox` was removed from notify in the cleanup.

### Not restored: simulation-shaped (in-process world runs, covered by `pnpm run sim`)

- `packages/network/test/network.test.ts` (ConsentNetwork arms and scenarios on the NYC world: the sim's `network` block), `packages/network/test/packs.test.ts` (the slop, peon and friends packs behind the ConsentNetwork: the `slop`, `peon`, `friends` blocks), `packages/network/test/flows.test.ts` and `staff.test.ts` (flows on the hand-built mini world with fakes).
- `apps/observatory/test/console.test.ts`, `game.test.ts`, `projector.test.ts`, `world-stepping.test.ts` (game mode in process).
- `packages/engine/test/*-conformance.test.ts`, `conformance.ts`, `attention-sim.test.ts`, `plans-sim.test.ts`, `slop-golden.test.ts` and the goldens (ported to `scripts/sim/conformance.ts` and the sim blocks).
- `packages/sim/test/*`, `packages/worlds/test/*` (the world, scheduler, oracle and app worlds: the sim blocks).

### Not restored: unit tests (one function or module with fakes)

- `packages/capital/test/{gates,ledger,store}.test.ts`
- `packages/core/src/{chatJson,llm,policy}.test.ts`, `packages/core/test/{clock,guard,guard-evasion,guard-fuzzy,replies}.test.ts` (the guard and replies corpora live in `evals/` and run in the sim's `evals` block)
- `packages/engine/test/*` (attention, audit-2026-10-08, complementarity, explain-leaks, filters, generators, group, judge-passes, minor-alternates, minors, opportunity, outreach, peon-pack, pitfalls, plans, properties, review-regressions, scoring-judge, send-time, slop-iteration2, slop-rater, slop-zips, v12, helpers, slopkit)
- `packages/evals/test/*`, `packages/judge/test/*` (both packages were removed or merged)
- `packages/network/test/{classify.golden,extract,units}.test.ts`, `slopworld.ts`
- `packages/notify/test/notify.test.ts`
- `apps/observatory/test/{scoring,scrub,web-escape,web-sinks}.test.ts`
- `packages/platform/test/{apps,body,consent,env,otp,phone,safety,sessions,turnstile}.test.ts` (in-memory, `createPublicApi` with fakes; the Postgres and HTTP paths are in `api.test.ts`, `db.test.ts` and `api-security.test.ts`), `fixtures/opt-out.jsonl` (now in `evals/`)
- The former plugin package's tests (mock runtime). The plugin lives upstream as `@elizaos/plugin-network` (`elizaOS/eliza` `packages/plugin-network`), pinned via `eliza.lock.json`. Its plugin tests run upstream; this repository checks pin and contract parity via `pnpm run check:mirror` and `packages/core/test/contract-mirror.test.ts`.
- `packages/mcp/test/plugins.test.ts` (the plugin snapshots equal a fresh build: `node --import tsx --env-file-if-exists=.env plugins/build.ts --check` in CI does this)
- `scripts/supply-chain.test.ts`, `scripts/wrangler.test.ts`, `scripts/synthetic/synthetic.test.ts` (static file checks)
- `sites/test/skill.test.ts`

### Not restored: smoke and live tests

- `deploy/smoke.test.ts`; `packages/core/src/{llm,openai,surplus}.smoke.test.ts`; `packages/engine/test/judge.live.test.ts`; `packages/judge/test/live.test.ts`; `packages/sim/test/live.test.ts`.

### Not restored: removed functionality

- `prototypes/messaging-blooio/tests/*`: the standalone receiver (`gateway`, `server`, `dedupe`), the simulated bus, the keyword handling and `first-send-guard` were deleted when blooio became `packages/blooio`; `live.readonly` and `live-fixtures` are live smoke tests whose fixtures held real Blooio ids. The queue and enforcement cases were unit tests of the queue with fakes; the queue is exercised through the service and notify integration tests.
- `prototypes/{connector-mcp,poc-agent-llm,poc-data-layer,poc-event-ingestion,poc-leak-gate}/**` and `reference/eliza-homepage/**`: the code is deleted.
