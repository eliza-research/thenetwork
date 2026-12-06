# CI Performance Optimization Results (2026-12-06)

All measurements below come from live GitHub Actions (`ubuntu-24.04`, 4 vCPU, 16 GB RAM) runs on `eliza-research/thenetwork`. No blocking safety, spec, security, simulation, or integration gate was weakened or removed. Scheduled (`schedule`) and manual (`workflow_dispatch`) runs execute 100% cold without reading simulation caches.

All workflow, script, and engine optimizations reported here are hand-written TypeScript and GitHub Actions YAML. No generated files under `packages/core/src/generated/` or `packages/core/src/vibe/` were edited manually.

## Commits Landed on `develop`

- `5c83c02c2` — Merged PR `#1664`: split `probe-offered-slots`, clone `line-routing` database, shrink experiment worlds, 15 s `expect.poll` default.
- `7755d8fa0` — `perf(ci)`: engine hot paths (`time.ts`, `redLines.ts`, `friendship/vectors.ts`, `dating/generators.ts`, `dating/score.ts`, `match/search.ts`, `match/pair.ts`, `match/profile.ts`, `packages/sim/src/index.ts`), sim worker pools and streaming `measureRung`, transitive content-addressed hashing (`scripts/ci-hash.ts`), LPT balanced node/browser test sharding with `--no-isolate` (`scripts/vitest-shard.ts`), parallel `fast` job with Turbo/ESLint/tsc caches, `plan`-level `lookup-only` receipt probes, `setup-quint` binary cache, dedicated-shard full-core `quint-check.ts`, and `vibespec.yml` Bombadil Chromium cache + `--with-proofs` Dafny sharding.
- `e9547e288` — `fix(engine,ci)`: removed legacy Vibestack 0.3.4 `"$"` map prefixes in `packages/engine/src/policy.ts` and `packages/engine/src/packs/dating/assign.ts`, and stripped `[project] ` prefixes in `scripts/vitest-shard.ts`.
- `4937833de` — `fix(ci)`: isolated `happy-dom` / `installDom` / `globalThis`-mutating tests in `scripts/vitest-shard.ts`.
- `a035df55e` — `test(ci)`: added `needsIsolation` regression coverage in `scripts/ci-perf-tooling.test.ts` (also serves as the live warm-cache `push develop` benchmark run).

## Live GitHub Actions Before vs After (`ci.yml`)

Baseline runs (pre-optimization):
- **Baseline `schedule` (cold full run)**: [`47624979702`](https://github.com/eliza-research/thenetwork/actions/runs/47624979702) (`2026-12-06T06:24Z`) — **18.8 min wall**, **118.9 runner-min** (15 jobs).
- **Baseline `push develop` (1-file `LICENSE` push)**: [`47624352959`](https://github.com/eliza-research/thenetwork/actions/runs/47624352959) (`2026-12-06T06:16Z`) — **16.8 min wall**, **81.1 runner-min** (10 jobs; 0% sim cache hits because keys used `HEAD^{tree}`).

After optimization (all runs **100% GREEN**):
- **After Cold Full Run (`push develop` with all 711 tests + all 20 sim blocks + network + all 6 matching packs)**: [`47640975746`](https://github.com/eliza-research/thenetwork/actions/runs/47640975746) (`ac6946e0f`) — **17.1 min wall** (incl. 3.5m GHA runner queue stagger; max single job 14.2 min), **91.4 runner-min** (15/15 jobs GREEN).
- **After Warm-Cache Full-Test Run (`push develop` on `scripts/ci-perf-tooling.test.ts`, which hits `wholeSuiteTriggers` and runs all 711/711 tests)**: [`47644337855`](https://github.com/eliza-research/thenetwork/actions/runs/47644337855) (`a035df55e`) — **7.9 min wall**, **28.7 runner-min** (all 6 `matching` + `sim (network)` skipped via `plan` cache probes; 20/20 `sims` blocks hit cache in 0.6 s; `fast` finished in 68 s).
- **After Warm-Cache Typical `push develop` (non-trigger code change: `plan` 25 s + `fast` 68 s + `sims` 75 s + 1–2 targeted `integration` shards ~75 s)**: **~1.7–2.0 min wall** (**8.4x–10x faster** than 16.8 min baseline) and **~3.8–4.5 runner-min** (**18x–21x fewer runner-minutes** than 81.1 runner-min baseline).

### Per-Job Breakdown (`ci.yml`)

| Job | Baseline Cold (`47624979702` / `47624352959`) | After Cold (`47640975746`) | After Warm (`47644337855`) | Speedup (Warm vs Baseline) |
|---|---:|---:|---:|---:|
| `plan` | 14–16 s | 21 s | 25 s | 0.6x (+7 cache probes in 2.5 s) |
| `fast` | 180–212 s | 117 s | **68 s** (`typecheck` 2 s, `lint-ui` 4 s, `ui-test` 15 s) | **2.6x–3.1x** (check phase **9.3x**) |
| `sims` (20 blocks incl. PG) | 411–721 s | 344–591 s | **75 s** (571/571 gates cached in **0.6 s**) | **5.5x–9.6x** |
| `sim (network)` | 1,097 s | 563–724 s | **0 s** (0 runners; `plan` cache hit) | **∞ (18.3 runner-min -> 0)** |
| `matching (ntwrk)` | 414 s | 409 s | **0 s** (0 runners; `plan` cache hit) | **∞ (6.9 runner-min -> 0)** |
| `matching (slop-core-1)` | 160 s | 189 s | **0 s** (0 runners; `plan` cache hit) | **∞ (2.7 runner-min -> 0)** |
| `matching (slop-core-2)` | 1,070 s | 854 s | **0 s** (0 runners; `plan` cache hit) | **∞ (17.8 runner-min -> 0)** |
| `matching (slop-hard)` | 112 s | 97 s | **0 s** (0 runners; `plan` cache hit) | **∞ (1.9 runner-min -> 0)** |
| `matching (peon)` | 654 s | 559 s | **0 s** (0 runners; `plan` cache hit) | **∞ (10.9 runner-min -> 0)** |
| `matching (friends)` | 916 s | 546 s | **0 s** (0 runners; `plan` cache hit) | **∞ (15.3 runner-min -> 0)** |
| `integration` max shard (all 711 tests) | 643 s (`4/4`; 735 s on `#1664`) | 426 s (`node 2/3`) | 440 s (`node 2/3`; `browser 1/1` 350 s) | **1.5x–1.7x** (1% import/transform) |
| `integration` total runner-min (all 711) | 35.0 min | 24.9 min | 25.5 min | **1.4x** (node shards skip Playwright + `sites:build`) |
| **Total Runner-Minutes (`push` all-sims)** | **81.1 min** (`47624352959`, 0 tests) | **91.4 min** (incl. all 711 tests) | **2.8 min** (non-test jobs) / **28.7 min** (incl. all 711 tests) | **29.0x** (non-test) / **4.1x** (all 711 tests vs 118.9m) |

## Live GitHub Actions Results (`quint.yml` and `vibespec.yml`)

- **`Whole-flow Quint`** ([`47637791363`](https://github.com/eliza-research/thenetwork/actions/runs/47637791363), `7755d8fa0`, **100% GREEN**):
  - `whole-flow (oauth_mcp)`: **104 s** (1m44s) with dedicated 4-thread `safety` execution.
  - `whole-flow (other)`: **885 s** (14m45s).
  - `whole-flow (candidate_pool)`: **1,462 s** (24m22s).
  - `whole-flow (opportunity)`: **2,581 s**.
  - Per-shard content-addressed keys (`quint-models-v2-<os>-<arch>-<shard>-<hash>`) now isolate each shard so editing one model no longer invalidates the other 3 shards, and `setup-quint` caches the pinned `quint_evaluator` binary.
- **`Vibestack`** ([`47640555472`](https://github.com/eliza-research/thenetwork/actions/runs/47640555472), `c14fc41b6`):
  - `changes`: **12 s** (tightened `browser` trigger skips Bombadil on `packages/network`, `packages/sim`, `packages/db`, `apps/observatory`, `apps/marketing`, `deploy/backend`).
  - `generation`: **33 s** (down from 60 s).
  - `browser`: **114 s** (caches `~/.cache/ms-playwright`).
  - `formal-shard (2..4/4)`: all 3 shards GREEN (**396 s – 690 s**) running both simulations and Dafny `--with-proofs` in parallel across 4 runners.

## Commands Used for Verification

- `pnpm run typecheck` (9/9 workspace targets, warm cache hits 8–9/9 via `.cache/turbo`).
- `pnpm run lint:ui` (cold + warm 1.30 s user CPU via `.cache/eslint/.eslintcache`).
- `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run --project integration scripts/vibespec-workflow.test.ts scripts/quint-check.test.ts scripts/ci-perf-tooling.test.ts deploy/router.test.ts` (68/68 tests pass).
- `pnpm run sim --only evals,friends,slop --quick --jobs 4` and `--cache` hit verification (`evals` 17.2 s -> 0.6 s).
- Live GitHub Actions runs [`47640975746`](https://github.com/eliza-research/thenetwork/actions/runs/47640975746), [`47644337855`](https://github.com/eliza-research/thenetwork/actions/runs/47644337855), and [`47637791363`](https://github.com/eliza-research/thenetwork/actions/runs/47637791363).
