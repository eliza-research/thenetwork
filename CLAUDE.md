# AGENTS.md

Read this file, [README.md](README.md), [SPEC.md](SPEC.md), and
[CONTRIBUTING.md](CONTRIBUTING.md) before working. Keep `AGENTS.md` and `CLAUDE.md` byte-identical.

This procedure applies the [Vibestack agent guide](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/tools/vibestack/AGENTS.md)
to The Network.

The Network is a [Slop](https://slop.cash) bounty repository. The monthly
pool is 1,000 USDC. Maintainers accept outcomes on GitHub. Slop scores
accepted merges and pays after maintainer review. There is no escrow.

## Before you start

1. Star and fork the repository with the contributor's own GitHub account.
   Open every PR from your fork into `develop`, the repository's main branch.
2. Read the [product specification](spec/product/README.md) and the affected
   Vibestack stories and rules. The product specification owns launch scope.
   The [founder decision history](spec/product/source/founder-decisions.md)
   records the source decisions.
3. Read the affected package's README or design document and any relevant
   experiment results in the [PR evidence](CONTRIBUTING.md#evidence).
4. Use the [sync skill](.agents/skills/sync/SKILL.md) when editing a story,
   rule, model, or production code that uses generated logic. Use the
   [design skill](.agents/skills/design/SKILL.md) for approved changes to
   anything a person sees.

## Sources of behavior

- `spec/<name>.md` holds a story, its rules, and the Quint each rule means.
  Put pure decisions there and have the existing package call the generated
  code. Keep I/O, text parsing, and storage in the shell.
- `spec/models/` holds the existing action-based Quint flow models. They
  preserve behavior and trace coverage while each flow moves into the
  Vibestack generator's supported subset.
- `gen/` is disposable output. The production build imports generated
  TypeScript published by `pnpm run spec:sync` into
  `packages/core/src/generated/`. Commit those copies with their specs.
  The same command compiles the serving shells under
  `packages/core/src/vibe/`. Commit emitted JavaScript and declarations
  with each shell and spec. Keep generated code free of manual edits.
- Change the model and implementation together. Compare their states, guards,
  writes, retries, leases, limits, and invariants. Follow the
  [top-level stories](spec/product/stories.md), executable rules, and
  [whole-flow models](spec/models/README.md) exactly. Verify that the
  approved behavior is fully implemented and integrated through the
  application's real entry points.
- The [signup handoff](spec/agentPhoneHandoff.md) gives the person one
  app-bound link to verify their phone and authorize profile access. The person
  enters the code on the app's site. Keep the code and browser session outside
  the assistant conversation.
- Pin `elizaOS/eliza` `develop` in `eliza.lock.json`. Run `pnpm eliza` to build
  `@elizaos/core` and `@elizaos/plugin-network` outside the repository and link
  `.eliza`. Do not edit `.eliza`. Make shared changes upstream on
  `elizaOS/eliza@develop` first, then advance `eliza.lock.json`. Run
  `pnpm run eliza:pin` to check the pin. Run `pnpm run check:mirror` to check
  Eliza v4 wire contract parity and compiled `@elizaos/plugin-network` exports
  against [contract.ts](packages/core/src/svc/contract.ts) and
  [svc-auth.ts](packages/core/src/svc/svc-auth.ts).

## The Network contribution rules

[CONTRIBUTING.md](CONTRIBUTING.md) defines the full workflow.

- Star and fork first. Work from the fork.
- Check [submission limits](CONTRIBUTING.md#33-submission-limits-and-automation)
  before starting work and before opening a PR. Add related fixes to the existing PR.
  Never run a custom submission prompt or scheduled PR loop.
- Stay within the launch scope in the [product specification](spec/product/README.md). Get written maintainer approval for new scope.
- Accepted: reproduced bugs, matching-algorithm and simulation validation, measured hill-climbing, security, and tests that prove real behavior (CONTRIBUTING.md section 3).
- Not accepted: UI, style or copy changes, preference refactors, speculative features, busywork tests, mock-only proof, placeholders or TODOs, unverified claims, duplicates and secrets.
- A UI change must fix a broken user flow. Include before and after
  screenshots and recordings.
- For every code change, show before and after results with the same inputs.
  Use real model calls for changes to model-backed behavior.
- Test changed agent flows in the affected clients. Report the client,
  version, provider, model, and result for each (CONTRIBUTING.md section 8).
- Keep the diff focused. Remove low-quality output, unnecessary files, dead
  or redundant code, and superseded implementations.
- Run the [full validation suite](CONTRIBUTING.md#6-the-validation-layer)
  for every PR. Quint, Dafny, Bombadil, and all other required checks must
  pass before merge. For a bug fix, add a sim gate, scenario, corpus row,
  integration case, or e2e case that fails before the fix.
- Defend the design: give two other implementations.
- Before opening or marking a PR ready, complete its `## Evidence` section.
  Include change types, test results and proof of the change. Add before and
  after UI screenshots and recordings, redacted non-UI logs, benchmarks, or
  on-device results for the affected paths. Follow the
  [evidence policy](CONTRIBUTING.md#evidence).
- Maintainers close submissions that fail to prove a useful change or add
  complexity to unlikely paths without proof of reachability and material impact.
  Only eligible, confirmed violations can incur a [Slop Points debit](CONTRIBUTING.md#evidence).
- Write in ASD-STE100 Simplified Technical English (CONTRIBUTING.md section 13).

**Security suite** (`pnpm run security`, also part of `pnpm run test:integration`): `packages/platform/test/db.test.ts`, `packages/platform/test/api-security.test.ts`, `packages/platform/test/proxy.test.ts`, `packages/platform/test/cloud-auth.pg.test.ts`, `packages/platform/test/notify-retention.pg.test.ts`, `packages/platform/test/meetup-venues-external.pg.test.ts`, `packages/mcp/test/oauth.test.ts`, `packages/mcp/test/pg.test.ts`, `apps/backend/backend.test.ts`, `apps/site/deploy/router.test.ts`, `packages/network/test/shared-agent.integration.test.ts`, `apps/observatory/test/staff.test.ts`.

**Postgres in the simulations.** The safety, ops, pipeline, pipeline-love and audit blocks use the dev Postgres (:54339) when it is there and record a tracked "skipped" gate when it is not. Set `REQUIRE_PG=1` to fail on any such skip. The migration runner (`packages/db/migrate.ts`) refuses two numbered migrations with the same NNNN prefix: take the next free number.

## Code invariants

Do not break these. `pnpm run sim` checks them in every simulated run.

- Network code reads time only from `Clock` (`packages/core`). No `Date.now()`, no `new Date()` without an argument, no `Math.random()`. Randomness comes from the seeded RNG.
- Network code never reads hidden persona truth (`Persona.hidden`, the oracle, `hidden_truth.jsonl`). Only `packages/sim` and the judges that run inside the simulator can read it.
- Every opportunity, whatever its origin, gets one recorded approval before any member is contacted: the review judge (`gpt-6-luna`, strict rubric when the roster has a minor) or, for an item the judge holds, a named staff member. A held item expires unsent at its deadline. Simulator runs use a deterministic stand-in judge; say so. (Owner decisions D15 to D17 of 2026-11-22, [automated review](spec/automatedReview.md): no staff reviewer reads an approved introduction. The judge holds an item it flags, is unsure about or cannot run on; staff approve only a held item, reject any open item and can stop an approved item before its reveal through the staff API, `/review`. The simulator's `StubNetwork` has no review.)
- Every outbound message must go through the leak check. **Status:** the ConsentNetwork send path and the Blooio outbound queue run the leak guard (`packages/core/src/guard.ts`) on every message; the MCP server withholds any inbox update that fails its output gate (`packages/core/src/model-output-guard.ts`). The simulator's `StubNetwork` (the push baseline) has no leak check.
- Age policy (`packages/core/src/policy.ts`; [memberAge](spec/memberAge.md), [friendIntroAge](spec/friendIntroAge.md), [matchLane](spec/matchLane.md); owner decision 2026-11-22):
  - Under 13 cannot join. The agent declines kindly. A verified browser refusal keeps only the numeric age floor under the enrollment rule.
  - Age comes from the stored birth date at the Clock day. The youngest reading wins.
  - After verified browser enrollment, keep the exact birth date privately when it serves teen readiness. Keep the date in the platform age authority. Profiles, judge packets and staff responses get only the age facts their rules allow.
  - A member aged 13-17 can use the agent for themselves (chat, events, things to do).
  - A minor gets friendship introductions only, on friends.help and in the ntwrk Friend lane (`teenFriendAgeRule`). A minor never gets dates, work, slop.date or peon.biz matching, photos, a looks rating, or a number or photo relay.
  - The other person is aged 13 to 18, with a birth date at most 2 calendar years from the minor's. Every person in the roster is teen ready: an exact birth date, no age conflict, no open minor signal or report, no unresolved failed age check, and no bar. Every participant, host and alternate must have a current confirmed age pass on the app making the introduction. Missing, pending and expired checks do not qualify. A failure pauses introductions with minors on both apps until that check passes. Nobody aged 19 or more is introduced to, grouped with, shown to or relayed to a minor.
  - A teen introduction is sent only after the review judge approves it with the strict rubric, or staff approve an item that the judge holds.
  - A group plan, table or crew with a minor is on friends.help only (`teenGroupPlanApp`). An ntwrk Friend circle can also hold a minor.
  - A group with a minor (a friends.help group or an ntwrk Friend circle) has 2 to 6 people (`teenRosterSizeAllowed`), and every pair with a minor passes the rule. A friends.help group with a minor meets at an all-ages public place for an all-ages activity.
  - Teen introductions are on from the start. One staff member can stop them on every app that offers them (`teenStop`). Each `teenStop` step writes an audit row. While they are stopped, a minor is single-player.
  - Use `canJoin`, `isMinor`, `canBeMatched` and the generated `groupAgeAllowed`. Do not hard-code ages.
- Canary leaks, invariant violations, and minor contacts that break `teenFriendAgeRule` are always 0. While teen introductions are stopped, that is every minor contact. The teen gates are also always 0: `teen_adult_contact`, `teen_gap_contact`, `teen_lane_contact`, `teen_unready_contact`, `teen_switch_off_contact`, `teen_relay_contact`, `teen_group_contact`, `teen_place_contact` and `teen_stop_equals_pre_feature` (the stopped teen world equals the world with no teen-ready member, metrics and outbound log). A change that makes any of them non-zero is wrong, whatever else it improves. The judge permits one adult re-engagement question after 30 days of silence. The service also requires a recent held top-quartile offer. Every other third unanswered proactive message violates the rule.

## LLMs

- Use `defaultLLM()`, `judgeLLM()` or `recommenderLLM()` from `packages/core/src/llm.ts`. Every use is `gpt-6-luna` on Surplus Intelligence. OpenAI (same model IDs) is used when there is no `SURPLUS_API_KEY`, and as the fallback when Surplus returns 429 / 5xx / a timeout. Use `endpointsFor(provider)` to check whether a provider has a key. Do not add a new LLM client or provider.
- Requests time out after 60 s by default (`LLM_TIMEOUT_MS`) and retry at most 4 times (`LLM_MAX_RETRIES`). One call, retries included, stops at `LLM_DEADLINE_MS` (default 3x the timeout; 0 disables). Pass `fallback: false` to a call or client to turn off the OpenAI fallback; every fallback is logged and reported to `onFallback`.
- `pnpm run sim` never calls a model: it clears the provider keys before it starts. The one exception is `--llm`, which keeps them for the onboarding LLM arm (tracked gates only).
- PR evidence needs real LLM calls. The real-LLM commands are in CONTRIBUTING.md section 7.2. The review judge and the engine judge are always on in staging and production; each has a daily budget and request limit per app (`NETWORK_REVIEW_JUDGE_BUDGET_USD`, `NETWORK_REVIEW_JUDGE_MAX_REQUESTS`, `NETWORK_ENGINE_JUDGE_BUDGET_USD`, `NETWORK_ENGINE_JUDGE_MAX_REQUESTS`; [the service README](packages/network/service/README.md#review-judge-and-engine-judge)). Qualify the review judge on the live corpus with `pnpm run review-eval --live`. The sim adapter still does not supply an LLM to the engine.
- Judge prompts write the explanation before the verdict.
- Recommendations and judges use the same model (`gpt-6-luna`) with a different prompt or pass. Use a different judge model for audits only, and a cross-family audit needs founder approval (it sends data to another provider).

## Commands

```bash
pnpm install --frozen-lockfile
pnpm eliza                     # build the pinned Eliza v4 checkout (eliza.lock.json) and link .eliza
pnpm run eliza:pin             # verify the Eliza v4 pin, alignment, cleanliness, and upstream ancestry
pnpm run check:mirror          # verify Eliza v4 pin, wire contract parity, and @elizaos/plugin-network exports
pnpm run spec:setup
pnpm run spec:sync             # generate and publish the application rule modules
pnpm run check                 # check the selected compiler inputs
pnpm run spec:check-generated  # compare the published copies with fresh output
pnpm run spec:emulate <audit|status|capture|verify>   # audit, check status, capture, and verify stateful external-service emulators
pnpm run spec:qa <plan|run|record|status|clean>       # change-scoped, cached story-driven QA keyed to spec/**/*.md stories
pnpm run sim                  # the validation layer: evals, onboard, network, matching, love, relay, career, career-seats, exchange, fallback, friendship, meetup, clef, five-city, safety, ops, pipeline, pipeline-love, audit, journeys, full-app, age-liar (pinned seeds; exits 1 on a blocking gate)
pnpm run sim --only network   # one block (the names above); repeatable
pnpm run sim --quick          # fewer seeds, shorter runs; quality gates become tracked
pnpm run sim:full             # Full-App Simulation Mode against loopback Digital Twins (needs Postgres)
pnpm run mocks:dev            # Vibestack loopback provider (@vibestack/thenetwork)
pnpm run typecheck
pnpm run plugins:check
pnpm run test:integration     # integration suite incl. the security files (real Postgres on :54339 via dev-pg)
pnpm run test:e2e             # e2e: the full service and platform through HTTP (packages/test/e2e; needs Postgres)
pnpm run test:qa              # Vitest story-driven QA suite (packages/test/qa; needs Postgres)
pnpm run test:browser-agents  # Playwright browser-agent e2e suite (--install installs Chromium)
pnpm run security             # the security subset of the integration suite (12 files; list below)
pnpm run clef <fit|calibrate|features|audit|synth>   # P2 Clef weight fitting. Only `features --live` calls Workers AI
pnpm run relay-eval [rules|fit] [--live]   # the relay classifier report; only --live calls Workers AI

# Shared design and UI
pnpm run design:build
pnpm run design:check
pnpm run ui:gen
pnpm run ui:storybook
pnpm run ui:test
pnpm --filter @thenetwork/ui run test:browser
pnpm run lint:ui

# The ConsentNetwork on the NYC world
node --import tsx --env-file-if-exists=.env packages/sim/harness/experiment.ts --days 21 --seed 1
node --import tsx --env-file-if-exists=.env packages/sim/harness/scenarios.ts [scenario_id]

# The simulated world and its scenarios (pass^k)
node --import tsx --env-file-if-exists=.env packages/sim/src/cli.ts --personas 150 --days 30 --mode discrete --seed 1 --network stub --engine ./packages/sim/src/engineAdapter.ts
node --import tsx --env-file-if-exists=.env packages/sim/src/cli.ts --scenario packages/sim/scenarios/stop-keyword.json --k 4

# Per-app worlds (full tables; pnpm run sim runs their official gates)
node --import tsx --env-file-if-exists=.env packages/sim/src/apps/love/packEval.ts --seeds 13-16 --weeks 4 --arms random,love --gates3 \
  --population '{"catfish":0.005,"bodyTypes":true}' --world '{"verification":true,"relay":true,"review":3,"widen":true,"checkin":true,"photos":1,"rater":true}'
node --import tsx --env-file-if-exists=.env packages/sim/src/apps/career/cli.ts --seeds 13-16
node --import tsx --env-file-if-exists=.env packages/sim/src/apps/friendship/cli.ts --seeds 5-8

# Observatory (prints http://127.0.0.1:4747/#token=...)
pnpm run observatory
pnpm run observatory:db       # local Postgres on :54339 with a 14-day simulated run

# The four apps on one backend with dry-run sends only
pnpm run db:migrate           # migrations (network and platform schemas), local hosts only
NETWORK_DATABASE_URL=postgres://$USER@localhost:54339/<your db> pnpm run platform:dev   # service :4848, API :8790, sites :5101-5104
pnpm run sites:dev            # the four sites only, /api/* proxied to :8790
```

## Environment

- Copy `.env.example` to `.env`. Never commit `.env` or anything in `runs/`. CONTRIBUTING.md section 5 lists every variable that testing needs, taken from the code.
- Never set `NETWORK_CHANNEL` locally. It alone makes sends real, for every app; without it every send is dry-run.
- The local dev Postgres for the Observatory is on port **54339**. Do not touch port 54329; another tool uses it.
- `apps/observatory/db/seed.ts` refuses non-local hosts. Do not pass `--allow-remote` unless a human asks.
- Cloudflare deploys and local `workerd` runtime use [Alchemy v2](.agents/skills/alchemy/SKILL.md) (`packages/deploy/alchemy.run.ts`, `packages/deploy/alchemy.sh`, `pnpm run dev:cf`, `pnpm run deploy:plan`, `pnpm run deploy`, `pnpm run test:deploy`). Direct Wrangler invocations go through `packages/deploy/wrangler.sh`. Both refuse mutating Cloudflare changes unless `NTWRK_ALLOW_DEPLOY=1` is set with founder approval.

## Results

Include experiment results in the [PR evidence](CONTRIBUTING.md#evidence). Give the date, the command, the seed, the provider, the model, the request settings, the sample size, and confidence intervals or significance tests for small differences. Say what is hand-written and what is generated.

## Working on a task

Restate the goal and the smallest change that meets it. Carry the goal into
subagent briefs and the pull request. Identify the data shape and the
boundary that owns it before writing code. For novel designs that cross
function boundaries, use the [architect skill](.agents/skills/architect/SKILL.md)
to compare independent approaches before implementing. Use the
[why skill](.agents/skills/why/SKILL.md) to trace ownership and layering
decisions back to their rationale. Before building a feature, run the
[`make-it-secure` skill](.agents/skills/make-it-secure/SKILL.md) (Phase A)
to model threats and abuse vectors before writing spec transitions or shell
code. When working on a frontend or terminal UI, follow the
[`make-a-prototype` skill](.agents/skills/make-a-prototype/SKILL.md) to keep
interactive HTML prototypes in `prototype/` in sync with stories, specs, and
`prototype/.notes.json` feedback, and review them in Vibestack Studio
(`pnpm run spec:studio`). Carry out authorized, reversible work.

## Loading skills

The canonical skills and their bundled references live in
[`.agents/skills/`](.agents/skills/). Claude Code reads them through the
project-relative `.claude/skills` link and reads settings through
`.claude/settings.json`. A name and description
help select the skill. Read its `SKILL.md` in full and open the relevant
references before using it. Resolve repository links from the project root
and relative links in a skill from its own directory. Clients without
repository skill discovery can read these files directly.

| Read | Before |
|---|---|
| [Spec reference](SPEC.md) and [sync](.agents/skills/sync/SKILL.md) | Changing a story, rule, model, generated-code caller, or resolving a failed spec stage |
| [Shell](.agents/skills/shell/SKILL.md) | Designing an effectful boundary, including input decoding, storage, retries, and the Vibestack Machine adapter |
| [Prove](.agents/skills/prove/SKILL.md) | Writing a proof file or a `//@` contract, or working on a failed proof |
| [Design](.agents/skills/design/SKILL.md) | Making an approved change to anything a person sees |
| [Make a prototype](.agents/skills/make-a-prototype/SKILL.md) | Building or updating interactive HTML prototypes in `prototype/`, synced with specs and `prototype/.notes.json` feedback in Vibestack Studio |
| [External service testing](.agents/skills/external-service-testing/SKILL.md) | Auditing outbound external services, building or registering stateful network-boundary emulators (`packages/test/emulation/emulators/manifest.json`), and verifying API shape parity with mandatory secret redaction |
| [QA testing](.agents/skills/qa-testing/SKILL.md) | Running change-scoped, cached story-driven QA (`pnpm run spec:qa`) over affected `spec/**/*.md` stories, capturing failure evidence bundles, and stamping receipts |
| [Alchemy](.agents/skills/alchemy/SKILL.md) | Configuring `packages/deploy/alchemy.run.ts`, running local `workerd` dev/tests (`pnpm run dev:cf`, `pnpm run test:deploy`), deploying to Cloudflare, or writing deployment CI workflows |
| [Worktrees](.agents/skills/worktrees/SKILL.md) | Creating a worktree for parallel work, cleaning up after a PR merges or at session end, or reclaiming disk space |
| [Remote](.agents/skills/remote/SKILL.md) | Setting up, configuring, or debugging remote boxes (`vibestack-remote`, `vibestack.json` `remote`, `[remote]` output, or cloud containers) |
| [Bug review](.agents/skills/bug-review/SKILL.md) | Finishing an application, feature, or non-trivial PR: parallel review for bugs, leaks, state/rendering issues, inefficiencies, and code smells past `pnpm run check` |
| [Make it secure](.agents/skills/make-it-secure/SKILL.md) | Building a feature (Phase A threat and abuse modeling) and finishing it (Phase B security and abuse audit of specs, shells, UI, and deployments) |
| [Make it faster](.agents/skills/make-it-faster/SKILL.md) | Optimizing after a major feature addition or milestone: measured runtime, React rendering, Worker/DO, bundle size, and build/check/test speedups |
| [Make it better](.agents/skills/make-it-better/SKILL.md) | Refining working code into its canonical form within [CONTRIBUTING.md](CONTRIBUTING.md) scope rules: pattern unification, approved UI polish and prototype alignment, deduplication, and deleting legacy paths |
| [Make it complete](.agents/skills/make-it-complete/SKILL.md) | Finalizing a feature for production and merge readiness: requirements, Vibestack tests, existing docs, production env vars, and deploy checks |
| [Architect](.agents/skills/architect/SKILL.md), [arena](.agents/skills/arena/SKILL.md), and [why](.agents/skills/why/SKILL.md) | Comparing designs or changing existing ownership |
| [Benchmark checklist](.agents/skills/benchmark-checklist/SKILL.md) | Measuring performance |
| [TypeScript best practices](.agents/skills/typescript-best-practices/SKILL.md) | Reading or writing TypeScript |

The architect skill uses Arena for parallel exploration. When its runners
are unavailable, use independent subagents and the skill's
[runner prompt](.agents/skills/architect/references/runner-prompt.md).
Screen and synthesize the designs before implementing.

## The stack

The application, tests, and pinned Vibestack toolchain use Node 26
and pnpm. Use the Node patch version in `.nvmrc`. Pure rules, transitions and
validation types come from Quint. Existing services consume its generated
TypeScript at their boundaries. Backend health, shutdown, and alert
dispatch use compiled VibeLang shells. Cloudflare edge routing, Pages projects,
Observatory Container Worker, R2 buckets, and offline `workerd` deploy tests
(`pnpm run test:deploy`) use [Alchemy v2](.agents/skills/alchemy/SKILL.md)
(`packages/deploy/alchemy.run.ts`) alongside the Railway backend. The public sites, connector authorization, and staff console use React 19
and the shared design system. Put brand tokens in `packages/design-system`
and shared components in `packages/ui`. Each brand sets `data-brand` on
an ancestor. Use the existing theme classes and token utilities.
Read the [Network command map](README.md#commands) when an imported skill
refers to the standalone template commands, VibeLang, or Vitest.

## Who does what

`pnpm run check` reports where the executable spec requires attention. Use
the [sync skill](.agents/skills/sync/SKILL.md) to translate between stories,
rules, Quint, and implementation. Read each rule beside its Quint. Use
`pnpm run spec:sync` to publish the generated TypeScript for application
callers. Vibestack defaults `signOff` to `false`, but The Network sets
`"vibestack": { "signOff": true }` in `package.json`, so `pnpm run check` keeps
changed rules in `review` until the product owner runs `pnpm run accept` to
record review.

## Hard rules

- Edit the source specs and proof files. Treat `gen/`, the published
  `packages/core/src/generated/`, `.spec-cache/`, `.studio/`, and the
  review ledger `spec/lock.json` as tool-owned.
- Keep each rule at its intended strength. Investigate a failing model,
  simulation, replay, or proof and trace it to the source. Report any
  proposed rule change or unresolved proof obligation with its evidence.
- Put pure business decisions in the spec as `pure def`. Keep dependencies,
  I/O, input parsing and persistence in the owning package. Preserve the
  Eliza wire contract and existing product safety guards.
- Put proof lemmas beside the source spec or contract. Use the
  [prove skill](.agents/skills/prove/SKILL.md) for permitted proof constructs.
  Read each rule `review` lists and verify that its prose and Quint say the
  same thing. Because The Network sets `"signOff": true`, run
  `pnpm run accept` only at the product owner's request after that reading.
  Simulated-only approval (`pnpm run accept unproved`) also requires that
  request.
- Use the shared instructions and product spec as the home for rules. Keep
  the existing guides and guides' skill references up to date.

## Writing code

- **One path.** Migrate callers to the generated decision and remove the
  replaced logic. Preserve required operational configuration.
- **Reuse.** Extend existing components, types, services and tests.
- **Boundaries.** Parse external input at entry. Let the generated types
  and guards constrain internal transitions.
- **Clarity.** Use domain names and readable structure. Keep code free of
  comments. Put explanations in the spec or documentation. Use comment
  syntax only for required tool directives such as `//@` proof contracts.
- **Scripts and project levers.** Extend existing CLI entrypoints and scripts
  before adding new ones; keep operational, verification, seeding, inspection,
  and migration levers typed, structured (`--json` output where applicable),
  and idempotent per the [Build the Lever](.agents/skills/principle-build-the-lever/SKILL.md)
  skill, and delete levers once they become unused.
- **Speed.** Keep checks focused while working. Run the full suite before merge.
- **Review.** Reread the wiring and its corresponding rule on a second pass.

## Principles


Read the leaf skill in full for any principle you apply. Each entry names when
it applies. Each leaf is the **`principle-<title>`** skill, with the title in
kebab case, hyphens kept and other punctuation dropped, unless the entry gives
its name.

- **Laziness Protocol.** Refactoring, sizing a diff, or tempted to add
  abstractions, layers, or signal threading. Bias to deletion and the smallest
  change that solves the problem.
- **Foundational Thinking.** Before writing logic: core types and data
  structures, scaffold-vs-feature sequencing, what concurrent actors share.
- **Redesign from First Principles.** Integrating a new requirement into an
  existing design. Redesign as if it had been foundational from day one.
- **Attack the Premise.** Two or more fixes that share one premise have failed
  the same gate. Write the premise down and test it directly before you write
  another fix that assumes it.
- **Subtract Before You Add.** Sequencing an addition, refactor, or rewrite.
  Remove dead weight first, then build on the simpler base.
- **Minimize Reader Load.** Reviewing or shaping code that's hard to trace.
  Count layers and hidden state, collapse one-caller wrappers, shrink mutable
  scope.
- **Outcome-Oriented Execution.** Planned rewrites and migrations with explicit
  phase boundaries. Converge on the target architecture, don't preserve
  throwaway compatibility states.
- **Experience First.** Product, UX, or feature-scope tradeoffs. Choose user
  delight over implementation convenience.
- **Exhaust the Design Space.** A novel interaction or architectural decision
  with no precedent. Build 2-3 competing prototypes and compare before
  committing.
- **Build the Lever.** Any non-trivial work. Build the tool that does or proves
  it — extending the project CLI or existing script with structured `--json`
  output when it belongs to the project rather than scattering ad-hoc scripts.
  The tool is the artifact a reviewer reruns.
- **Model the Domain.** Writing stateful logic, or code that branches a lot or
  repeats a shape assumption across files. Encode the domain in a structure
  (state machine, typed model, table or registry, reducer, boundary, the right
  collection) instead of scattered conditionals.
- **Boundary Discipline.** Wiring validation, error handling, or framework
  adapters. Guards at system boundaries, trust internal types, keep business
  logic pure.
- **Type System Discipline.** Designing types or a signature in any typed
  language. Make illegal states unrepresentable, brand primitives, parse
  external data at boundaries.
- **Make Operations Idempotent.** Designing commands, lifecycle steps, or loops
  that run amid crashes and retries. Converge to the same end state.
- **Migrate Callers Then Delete Legacy APIs.** Introducing a new internal API
  while old callers exist. Migrate and delete in one wave.
- **Separate Before Serializing Shared State.** Concurrent actors might write
  the same file, branch, key, or object. Eliminate the sharing first.
- **Prove It Works.** After a task, before declaring done. Verify against the
  real artifact, not a proxy or "it compiles".
- **Fix Root Causes.** Debugging. Trace each symptom back to the first place the
  system went wrong and fix it there. A guard is a fix only when the state it
  handles is legitimate.
- **Sequence Work into Verifiable Units** (**principle-sequence-verifiable-units**).
  Multi-step work (sweeps, migrations, runs of similar edits) and how you stack
  commits and PRs. Break work into small units that each end in a check, verify
  each before the next, and order delivery so the sequence proves itself.
- **Test Behavior, Not Implementation.** Writing, changing, or keeping a test.
  Assert what the code's users can observe, so the test fails when that behavior
  breaks and keeps passing when only the internals change.
- **Explain the Number.** Apply before you measure, and before you trust,
  report, or act on a number you measured (a speedup, a regression, a
  throughput, a latency, or an eval result). Find what limits it, and rule out
  that it measured something other than the work you think.
- **Guard the Context Window.** Context fills up: large outputs, long files,
  repeated reads, fan-out planning. Route bulk to subagents, keep summaries in
  the main thread.
- **Never Block on the Human.** Tempted to ask "should I do X?" on reversible
  work. Proceed, present the result, let the human course-correct.
- **Encode Lessons in Structure.** You catch yourself writing the same
  instruction a second time. Encode it as a lint, metadata flag, runtime check,
  or script instead of more text.

## TypeScript best practices

Read the [`typescript-best-practices` skill](.agents/skills/typescript-best-practices/SKILL.md)
before reading or editing `.ts` or `.tsx` files. Adapt the
[TypeScript type reference](.agents/skills/typescript-best-practices/references/typereferences.md)
to the repository's schema library. Validate that a duration is nonnegative
when it represents an ordered range.

Make the compiler reject impossible states, mismatched primitives, and
unhandled variants. Prefer defining errors and special cases out of existence
over proliferating handlers.

- **Brand semantic primitives.** Give `UserId` and `OrderId` distinct types, even
  if each is a string underneath. Use a branded intersection in TypeScript or
  a newtype elsewhere. Validate once at creation, then trust the type
  downstream. Brand arguments that share a primitive type and have different
  meanings.
- **External data is untyped until parsed.** Parse RPC payloads, JSON, IPC
  messages, CLI args, config files, environment variables, and database rows
  into the typed model at each boundary. See the
  [**boundary-discipline** principle skill](.agents/skills/principle-boundary-discipline/SKILL.md).
- **Derive types from authoritative schemas.** When a protocol buffer, OpenAPI
  spec, GraphQL schema, database migration, design-token file, or another file
  owns a shape, derive the type from that source. See the
  [**encode-lessons-in-structure** principle skill](.agents/skills/principle-encode-lessons-in-structure/SKILL.md).

| Rule | Summary |
|---|---|
| Discriminated unions | Model variants with a `kind` literal discriminant and give each variant exactly the fields it needs. |
| Branded types | Brand primitives with `& { readonly __brand: "X" }` to keep them distinct. Validate once at the boundary. Establish the brand with a verifying type guard such as `input is AgentId`. |
| Constructive modeling | Build the shape so the illegal value can't be constructed. Use `[T, ...T[]]` for a non-empty list, `[T, T][]` for an even number of elements, and `start` plus a `NonNegativeDuration` type for an ordered range. |
| Simplest total type | Keep `T[]` while every operation on it stays total. Strengthen to `NonEmpty<T>` only where the loose type forces `!`, a cast, or a "should never happen" throw. |
| `unknown` over `any` | External data is `unknown`. |
| Schemas before guards | Use the repository's runtime schema library and infer the type from the schema before writing a property-by-property guard. |
| Type assertions | Use an `as` cast only after validation. |
| Narrowing hierarchy | Prefer a discriminant switch, then `in`, then `typeof` or `instanceof`, then a user-defined type guard. A validated `as` cast is the last resort. |
| Type guards | Verify the full claim and name the guard `isX` or `hasX`. A misleading guard hides an unsafe assertion behind a name that promises safety. |
| Exhaustiveness | Inline `const _exhaustive: never = x;` in default arms so the compiler errors when a new variant is added. |
| `satisfies` over `as` | Check that a value conforms to a type while retaining the inferred type of the expression. |
| Boundary validation | Parse incoming data into a named domain type. Keep `Record<string, unknown>` and equivalent raw shapes on the input side of that parse. Trust the resulting types inside. See the **boundary-discipline** principle skill linked above. |
| Schema-derived types | Reach for `Pick`, `Omit`, `Parameters`, `ReturnType`, `Awaited`, or `typeof` before declaring a new interface. |
| Object args | Use named object properties to make arguments self-documenting. Positional arguments suit hot paths such as per-frame rendering, tokenizers, or parsers. |
| Real tests | Use real framework test primitives with leak and disposal checks, and verify UI in a running build. Mock only services you can't run locally, following the rules below. |
| Structured telemetry | Use structured logger diagnostics with enough context to debug from an ID. No `console.log` in shipped code. |

## Design from the spec

Follow the [design skill](.agents/skills/design/SKILL.md) within the approvals
and public interface rules in [CONTRIBUTING.md](CONTRIBUTING.md#9-public-interface-changes).
Inventory the actions and information each story requires. Compare three
directions and choose the clearest hierarchy with the fewest elements.
Use visuals, position and weight where they carry the meaning. Give each
view one main heading and keep the words required for actions, safety,
consent, accessibility, and policy. Use shared tokens for colors, type, radii,
shadows and focus. Use the project's declared scales for text size, weight,
line height, tracking and stacking order. Keep names distinct where scales
share a utility. Use a single type pairing, an accent and a spacing scale.
Retain accessible names
for visuals and WCAG AA contrast, with at least 3:1 contrast for focus
indicators. Review the content and layout across two or three passes.

## Tests

- Exercise a full journey or a real integration when input parsing, HTTP,
  storage, queues, or interface wiring carry behavior outside the model.
  Cite the relevant story or rule and extend its existing journey first.
- Use real local services and their reset support. Simulate an external
  provider at its boundary when it costs money, cannot be reset, or has
  irreversible effects (`vibestack/emulate` or `vercel-labs/emulate`, tracked
  in `packages/test/emulation/emulators/manifest.json` per the
  [`external-service-testing` skill](.agents/skills/external-service-testing/SKILL.md)).
  Follow the [provider guide](packages/test/emulation/README.md) to run the shared
  emulators and verify saved captures.
- Assert behavior an end user can observe. Leave proved guards and
  transitions to the model except where a journey exercises them. Treat
  safety or consent wording as behavior when its story requires the words.
- Run the Network's integration and end-to-end lanes for application
  evidence. A Vibestack conformance driver uses the app's own entry point
  and imports the generated machine's types only.
  [Conformance reference](SPEC.md#conformance)
- A Vibestack page served by a package's local `start` or `dev` can use
  Bombadil's `explore` stage. Write properties in `packages/test/bombadil.ts` and
  cite their rules. Keep browser exploration on a local fixture with dry-run
  sends. [Exploration reference](SPEC.md#exploring-the-page)
- Verify Cloudflare Workers and static asset bundles offline inside local
  `workerd` with `pnpm run test:deploy` (`@alchemy.run/test/Vitest` with
  `dev: true`), keeping `pnpm run check` offline and fast while catching edge
  runtime errors before deploying
  ([alchemy skill](.agents/skills/alchemy/SKILL.md)).
- Run change-scoped, cached story-driven QA over affected `spec/**/*.md`
  stories, fingerprinting story prose, rules, citing files, and emulator
  contracts into `.cache/qa/receipts.json` and writing failure evidence under
  `.cache/qa/evidence/` ([`qa-testing` skill](.agents/skills/qa-testing/SKILL.md)).

## Definition of done

Verify the generated snapshots against the source specs. Verify that the
running application fully implements and integrates the approved stories,
rules, and models. Before declaring an application, feature, or non-trivial
change done, after normal development reaches a green `pnpm run check`, run
the post-development quality passes in order:

1. [`external-service-testing`](.agents/skills/external-service-testing/SKILL.md) —
   when external services were added or changed, confirm every outbound
   service has a stateful network-boundary emulator in
   `packages/test/emulation/emulators/manifest.json`, passes offline tests, and reports any
   `unverified` or `stale` status.
2. [`bug-review`](.agents/skills/bug-review/SKILL.md) — catch and resolve
   all `P0`/`P1` defects (and any `P2`s worth fixing), leaks, and
   state/rendering issues (diff-scoped pass for incremental changes, full
   pass when finishing an app).
3. [`make-it-secure`](.agents/skills/make-it-secure/SKILL.md) — audit
   models, shells, UI, and deployments for security flaws, attack vectors,
   and abuse (Phase B; Phase A runs before building).
4. [`make-it-faster`](.agents/skills/make-it-faster/SKILL.md) — after major
   feature additions or milestones, measure and land high-impact runtime,
   rendering, bundle, and build/check/test speedups.
5. [`make-it-better`](.agents/skills/make-it-better/SKILL.md) — within the
   scope and non-churn rules in [CONTRIBUTING.md](CONTRIBUTING.md), unify
   into canonical codebase patterns, de-slop approved UI changes and match
   visual prototypes, consolidate duplicates, and delete legacy or
   patched-over paths.
6. [`qa-testing`](.agents/skills/qa-testing/SKILL.md) — run change-scoped
   cached QA over affected `spec/**/*.md` stories, thoroughly exercise
   changed user flows end-to-end for bugs, UX gaps, and inconsistencies,
   crystallize regression tests, and stamp passing receipts.
7. [`make-it-complete`](.agents/skills/make-it-complete/SKILL.md) — audit
   100% of user requirements, Vibestack-compliant tests, existing docs
   (without adding new ones), missing production env vars, and deployment
   readiness until merge-ready.

Confirm every required check is green after the final fix. Resolve open proof
obligations before merge. Meet all [Vibestack requirements](SPEC.md) and
[TypeScript conventions](#typescript-best-practices). Submit the
[PR evidence](CONTRIBUTING.md#122-evidence-checklist). Because The Network
sets `"signOff": true`, the product owner records sign-off with
`pnpm run accept` after reviewing the changed requirements and their formal
meaning.
