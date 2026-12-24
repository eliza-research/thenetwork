# The Network

The Network introduces people for dates, friendship, and work, and finds
things to do. You use it by text, through the AI assistant you already use.
Nobody is introduced until both people say yes.

[Product specification](spec/product/README.md) ·
[User stories](spec/product/stories.md) ·
[Flow models](spec/models/README.md) ·
[Quick start](#quick-start) ·
[Deployment](#deployment) ·
[Contributing](#contributing)

## Highlights

- **Nothing to download.** Give one line to the AI assistant you already
  use, or start in iMessage.
- **Consent first.** The Network asks one person first, without names. It
  asks the other person only after a yes. It shares first names only after
  both say yes, and a "no" stays private.
- **Reviewed before contact.** A review judge approves or holds every
  introduction. Staff decide the held items, and a held item expires unsent.
- **18+ launch default & strict teen rules.** v1 launches 18+ adults-only
  (`NETWORK_ALLOW_MINORS=0`). When enabled, members aged 13 to 17 get verified
  friendship introductions only, on friends.help and ntwrk.party, with peers
  aged 13 to 18 born at most 2 years apart.
- **Real plans.** The Network offers times and a public place, sends a
  reminder and a check-in, and asks how it went.
- **Member control.** Pause matching, set quiet hours, or text STOP to stop
  every app on the line.
- **One identity, four apps.** One verified phone has a separate membership
  and separate consent for each app.
- **Checked rules.** Each rule is written in Quint and generates the code
  that runs. Dafny proofs and simulated worlds must pass before a change
  merges.

The launch city is New York City.

## Four apps, one backend

<table>
  <tr>
    <td width="50%" valign="top">
      <b>ntwrk.party</b><br>
      The open home of The Network. Build your network through your agent across friends, dating, and work.
    </td>
    <td width="50%" valign="top">
      <b>slop.date</b><br>
      Love by text. Only adults are matched.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>friends.help</b><br>
      Group activities near home and repeat meetups, at public places.
    </td>
    <td width="50%" valign="top">
      <b>peon.biz</b><br>
      Work introductions for adults. People make every hiring decision.
    </td>
  </tr>
</table>

## The Observatory

The [Observatory](apps/observatory/README.md) is one staff console for the four apps.
It shows every member, introduction, and meeting, with the review queue and
the safety cases. On production data, the text that members write stays
hidden by default. Game mode runs the same console on a simulated New York.

## Quick start

Use Node 26, Corepack 0.35.0, pnpm 10.24.0, and PostgreSQL 16. The Node patch
version is in `.nvmrc`. `pnpm run check` also needs Dafny 4.11 for its proofs.

```bash
npm install --global corepack@0.35.0
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm run spec:setup    # install the pinned Vibestack toolchain
pnpm eliza             # prepare the pinned Eliza runtime and build the local Network plugin
pnpm run gen
cp .env.example .env   # never commit .env
```

### Run it

Do not set `NETWORK_CHANNEL` on your computer. It makes sends real. Without
it, every send is a dry run.

Run each command in its own terminal.

```bash
NETWORK_DATABASE_URL=postgres://$USER@localhost:54339/platform_dev pnpm run platform:dev
pnpm run observatory
```

| Command | What starts | Address |
|---|---|---|
| `pnpm run platform:dev` | The dev Postgres, the API, the staff API, and the four sites | ntwrk.party `127.0.0.1:5101`, slop.date `:5102`, peon.biz `:5103`, friends.help `:5104`, API `:8790`, staff API `:4848` |
| `pnpm run observatory` | The Observatory in game mode. It prints a link with a token. | `127.0.0.1:4747` |

Open the sites at `127.0.0.1`, not `localhost`. The MCP pages check the
origin.

### Validate

```bash
node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts up
pnpm run typecheck
pnpm run check
pnpm run sim
pnpm run test:integration
pnpm run test:e2e
```

[CI](.github/workflows/ci.yml) runs on non-draft pull requests into `develop`
or `main` and on pushes to `develop`. It skips documentation-only changes.
It checks types, UI lint, the site builds, the worker, signed proxy requests
and the Eliza contract. Run the full validation suite locally.

The simulator runs offline and calls no model. The integration and e2e suites
use real Postgres and HTTP. [CONTRIBUTING.md](CONTRIBUTING.md#6-the-validation-layer)
lists the checks and test requirements.

### Shared browser-agent checks

Use Node 26 and a trusted
[vibestack-emulators](https://github.com/lalalune/vibestack-emulators)
archive or source checkout. Extract the archive on the test machine. For
a source checkout, run `pnpm install` there first. Set the directory
below to the folder that contains `qa/agent.mjs`. In The Network checkout,
run these commands.

```bash
export VIBESTACK_EMULATORS_DIR=/absolute/path/to/vibestack-emulators
pnpm run test:browser-agents --install --websites craigslist gmail
pnpm run test:browser-agents --websites
```

`--websites` selects the shared website suite. Omit the site IDs to run
every site in the catalog. The runner starts a local server on a free port
and closes it at the end. It uses `startWebsiteTwins` from the agent.
For older packages, it loads `src/server.ts`. Set `VIBESTACK_TWINS_URL`
to use an existing loopback server. Run the browser, server and client
on the same host.

The shared API signs in to a new synthetic run and approves its demo
challenge. The Network browser agent finds the search field by its
accessible name, reads back a unique query from the accessibility tree
and reopens the page to verify the saved query. The JSON field `verified`
lists the sites that passed.

With a shared package that exports `resultActionVersion = 1`, the agent
also searches for a known item, checks the result form and opens the
matching detail or Gmail thread. The `opened` list records each site
where the agent verified the detail heading. Older packages return only
`verified`. Each check resets its own run and needs no model or provider
account. The regular `test:browser-agents` suite uses the built-in HTTP twins.

To run the shared practice tasks, set the mode for one command and add
`--browse`. The driver uses a fresh local simulation and resets it on exit.

```bash
VIBESTACK_TWINS_PRACTICE=read-only pnpm run test:browser-agents --websites --browse craigslist gmail
VIBESTACK_TWINS_PRACTICE=approve-local pnpm run test:browser-agents --websites --browse --run example gmail gcal
```

`read-only` searches each selected site and checks for results.
`approve-local` permits the listed task's final action in the simulation.
If you attach a server, `--run` selects the run that supplies the site
restrictions. A restricted site stays read-only. The attached run is unchanged.
The command fails if the shared checkout lacks native action support.

## Deployment

| Part | Where it runs |
|---|---|
| The four sites | Cloudflare Pages, one project for each site. An edge router sends API and MCP requests to the backend. |
| Backend | One Railway service for the four apps, the MCP server, and the staff API. |
| Database | Railway Postgres on the private network. |
| Observatory | A Cloudflare container Worker behind Cloudflare Access. |
| Photos and backups | Two private Cloudflare R2 buckets. A daily Railway job writes an encrypted backup. |

[Alchemy v2](.agents/skills/alchemy/SKILL.md) owns the Cloudflare resources
in `packages/deploy/alchemy.run.ts`.

> [!WARNING]
> Read the [deployment restrictions](CONTRIBUTING.md#52-variables-you-must-not-set-locally)
> before any deploy. `pnpm run deploy` stops unless `NTWRK_ALLOW_DEPLOY=1` is set.
> Get founder approval before you set it. In production, `NETWORK_CHANNEL`
> makes sends real.

```bash
pnpm run test:deploy   # check the edge router offline in workerd
pnpm run dev:cf        # run the Cloudflare stack on your computer
pnpm run deploy:plan   # show the changes; read-only
pnpm run deploy        # apply the changes
```

Each push to `main` starts a [site deployment](.github/workflows/deploy-sites.yml).
After production approval, the workflow builds all four sites, checks the worker
offline, and publishes only if the commit is still the head of `main`.

Build both Railway images from the repository root. In each service, set
the config file path to [`/apps/backend/railway.toml`](apps/backend/railway.toml)
or [`/apps/backup/railway.toml`](apps/backup/railway.toml). If the backend
uses the fitted relay weights from the image, set `RELAY_CLEF_WEIGHTS_PATH`
to `packages/engine/src/clef-relay-weights.json`. Leave it unset to use the
built-in defaults.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you start. AI coding agents
must also read [AGENTS.md](AGENTS.md).

Star and fork this repository with your own GitHub account. Open every pull
request from your fork into `develop`, the default branch.

This repository is a [Slop](https://slop.cash) bounty repository with a
monthly pool of 1,000 USDC. Maintainers accept outcomes on GitHub. Slop
scores accepted merges and pays after maintainer review. Nothing is
guaranteed or held in escrow.

<details>
<summary>Repository map</summary>

| Path | What it is |
|---|---|
| `packages/core` | Shared contract: domain types, `Clock`, seeded RNG, the age policy (`policy.ts`), the outbound leak guard (`guard.ts`), the reply and opt-out parsers (`replies.ts`), the run-log schema, and the LLM clients (`llm.ts`) |
| `packages/db` | Local PostgreSQL setup, the migration runner, SQL migrations and isolated test database helpers |
| `packages/engine` | The matching and opportunity engine (PRD 33) with one pack per app: filters, retrieval, generators, scoring, LLM judge passes, group composer, fairness, attention budget ([README](packages/engine/README.md)) |
| `apps/site` | React source for the brand-specific public sites. |
| `packages/design-system` | Shared type scales, spacing, themes, and per-brand colors. |
| `packages/ui` | Shared application, connector, and console components and stories. |
| `packages/network` | The ConsentNetwork: a recorded approval (the review judge, or staff for a held item) before any member contact, consent-first probes, request fulfilment, safety and trust, the leak guard on every send, Postgres state. `service/` is the production service. `packages/sim/harness/` holds its simulations ([service README](packages/network/service/README.md)) |
| `packages/sim` | The simulator: personas with hidden truth, the oracle, persona agents, the per-app worlds (`src/apps`) and the judge ([README](packages/sim/README.md)) |
| `packages/blooio` | The Blooio iMessage and SMS channel and its outbound queue ([README](packages/blooio/README.md)) |
| `packages/notify` | The single inbox and the delivery scheduler ([README](packages/notify/README.md)) |
| `packages/platform` | The shared backend for the four apps: people, phones, memberships, consent, blocks, login and the public API ([README](packages/platform/README.md)) |
| `packages/mcp` | The remote MCP server and its OAuth for agent-first sign-up ([README](packages/mcp/README.md)) |
| `apps/observatory` | The admin console and simulator visualizer ([README](apps/observatory/README.md)) |
| `packages/scripts/eliza` | Builds `@elizaos/core` at the revision in `eliza.lock.json` and links the checkout at `.eliza`. |
| [`packages/plugin-network`](packages/plugin-network/) | The Eliza v4 plugin for `SET_STATE`, `GET_UPDATES`, and `RELAY`. |
| `packages/core/src/svc` | The service contract and HMAC signing rules that `pnpm run check:mirror` compares with the local plugin. |
| `apps/ntwrk.party`, `apps/slop.date`, `apps/peon.biz`, `apps/friends.help` | Domain skills, static files, Pages settings and build output. Each app uses the [shared site builder](apps/site/README.md). |
| `apps/backend`, `apps/backup` | Service entry points, images, Railway settings and service tests ([deployment guide](#deployment)). |
| `packages/deploy` | Shared Alchemy stack and Cloudflare command guards. Pages code lives in `apps/site/deploy`. |
| `packages/claude-plugin`, `packages/openai-plugin` | [Agent plugins](apps/site/PLUGINS.md) built from the same four skills. Run `pnpm run plugins:check` to check the snapshots. |
| [`packages/test/emulation`](packages/test/emulation/README.md) | Shared provider setup, service manifest, browser agents and integration tests. |
| `packages/test` | Shared drivers, fixtures, live tests and cross-service end-to-end and QA suites. |
| `packages/scripts` | Type checking, simulation cache keys and spec commands. |
| `packages/sim/evals`, `packages/sim/synthetic` | Evaluation corpora, runners and [synthetic members](packages/sim/synthetic/README.md). |

Edit `@elizaos/plugin-network` in this workspace. The plugin signs requests to
`/internal/set-state`, `/internal/updates`, and `/internal/relay` on the
[Network service](packages/network/service/README.md). Run `pnpm eliza` to
rebuild it against the pinned Eliza v4 runtime. Do not edit `.eliza`. Make
runtime changes in `elizaOS/eliza@develop` before you advance `eliza.lock.json`.

The [plugin spec](packages/plugin-network/spec/network/index.md) and its
Dafny proof live with the plugin. `pnpm eliza` supplies the shared action
and role definitions from the pinned checkout. It generates the local
adapter and compiles the plugin. Run `pnpm --filter @elizaos/plugin-network test`
to exercise the three actions or `pnpm --filter @elizaos/plugin-network check`
to check the plugin spec and its driver.

</details>

Earlier reports cited in the source are in the [documentation archive](https://github.com/eliza-research/thenetwork/tree/ce1d66ed10e10aef31ddcea2d1fe2c963f51b9b0/docs).
Use the [product specification](spec/product/README.md) for current rules and
[deployment instructions](#deployment) for current service paths.

## Built on Vibestack

[Vibestack](https://github.com/lalalune/vibestack) puts each story, its
rules, and the formal behavior of those rules in one Markdown file. The Quint
in a rule generates the TypeScript that the application runs. The checker
simulates the model, compares it with the TypeScript, and runs Dafny proofs.

```mermaid
flowchart LR
  spec["Story and rule in spec/&lt;name&gt;.md"] --> quint["Quint definition"]
  quint --> gen["Generated TypeScript"]
  gen --> app["Application shell"]
  quint --> checks["Simulation and Dafny"]
  gen --> checks
  app --> test["Journey tests with real services"]
```

| Layer | Source and checks |
|---|---|
| Product | Stories and acceptance rules in [the product specification](spec/product/README.md). Product owners record approval in `spec/lock.json` with `pnpm run accept`. |
| Decisions | Quint in the [executable specs](SPEC.md#writing-a-spec) generates TypeScript. The checker simulates the model, compares TypeScript traces, and runs Dafny proof obligations. |
| Effects | VibeLang shells check [backend health](packages/core/src/vibe/backendHealthShell.vibe), drain [shutdown work](packages/core/src/vibe/backendShutdownShell.vibe), and dispatch [operations alerts](packages/core/src/vibe/opsAlertShell.vibe) and [inbox digests](packages/core/src/vibe/notificationDigestShell.vibe). `pnpm run spec:sync` compiles the shells and their generated Effect adapters. |
| Application | Node 26 serves the backend and console. React 19 renders the public sites, the connector pages and the staff console from one shared design system. |
| Conformance | The spec checker compares the app's observed state and effects with generated rules. The conformance journeys are under [Commands](#commands). |

HTTP, SQL, text parsing, and the other I/O stay with the package that owns
the boundary. The [spec reference](SPEC.md) gives the format. The
[pinned Vibestack README](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/tools/vibestack/README.md) is the complete
standalone guide.

### Commands

The imported skills describe standalone Vibestack. Use these equivalents
from The Network root.

| In standalone Vibestack | In The Network | Purpose |
|---|---|---|
| `pnpm install` | `pnpm install --frozen-lockfile`, then `pnpm run spec:setup` and `pnpm eliza` | Install the app and toolchain, prepare Eliza v4, and build the local plugin. |
| | `pnpm run eliza:pin`, `pnpm run check:mirror` | Check the Eliza v4 pin, wire contract parity, and compiled `@elizaos/plugin-network` exports. |
| `pnpm gen` | `pnpm run gen` | Generate the executable modules into `gen/`. |
| `pnpm check` | `pnpm run check` | Run the Vibestack checks on the executable spec inputs. |
| `pnpm studio` | `pnpm run spec:studio` | Open the spec editor on the local projection. |
| `spec watch` | `pnpm run spec:watch` | Repeat checks when the local projection changes. |
| `pnpm new <name>` | `pnpm run new <name>` | Scaffold a child spec. |
| `pnpm accept` | `pnpm run accept` | Product owner sign-off after a fresh check. |
| `pnpm selftest` | `pnpm run spec:selftest` | Exercise the pinned toolchain against its fixtures and standalone examples. |
| `pnpm demo` | `pnpm run spec:demo` | Run the standalone order example. |
| | `pnpm run spec:sync` | Generate the TypeScript snapshots and compile the serving VibeLang shells. |
| | `pnpm run spec:check-generated` | Compare checked-in TypeScript and VibeLang output with fresh generation. |
| | `pnpm run spec:conformance <module>` | Run one spec's simulation and compare it with the app through its driver or recorded trace. |
| | `pnpm run spec:explore` | Explore the real Career signup page in Chromium. |
| | `pnpm run spec:emulate <audit\|status\|capture\|verify>` | Audit, check status, capture, and verify stateful external-service emulators (`packages/test/emulation/emulators/manifest.json`). |
| | `pnpm run spec:qa <plan\|run\|record\|status\|clean>` | Run change-scoped, cached story-driven QA keyed to `spec/**/*.md` stories. |
| | `pnpm run mocks:dev` | Start the [Vibestack agent sandbox](packages/test/emulation/README.md#run-an-agent-against-the-provider). Add `--json` for its loopback URLs and test environment. |
| | `pnpm run test:browser-agents --websites` | Run the browser agent against all shared local websites. Append IDs such as `craigslist gmail` to select sites. |
| | `pnpm run quint:check` | Exercise the action-based flows in `spec/models/`. |
| | `pnpm run typecheck`, `pnpm run test:integration`, `pnpm run test:e2e`, `pnpm run test:qa`, `pnpm run test:browser-agents`, `pnpm run sim`, `pnpm run sim:full` | Check the application, QA and browser-agent suites, and simulation harnesses. |

<details>
<summary>Conformance journeys and browser exploration</summary>

The root install downloads the pinned Vibestack source into ignored
`.vibestack/`. [The installer](packages/scripts/setup-vibestack.ts) verifies
the archive before extraction. This revision includes the local Dafny compiler
fix. Run `pnpm run spec:setup` to install its locked dependencies.

The spec checker uses an executable projection of `spec/` and the
conformance inputs under `packages/test/`. Normal checks, generation, and focused
conformance reuse completed Quint, LemmaScript, and Dafny actions in
`.spec-cache/formal`, keyed by the installed tools and their inputs. Each
projection recomputes stage results and runs the application journeys.
Acceptance and nightly checks start with an empty cache.

| Journey, as the `<module>` of `spec:conformance` | What it compares |
|---|---|
| [`sharedLineConsentJourney`](spec/sharedLineConsentJourney.md), [`savedProfileJourney`](spec/savedProfileJourney.md), [`turnReceiptJourney`](spec/turnReceiptJourney.md) | Shared-line consent, the saved profile, and the gateway turn receipt, through signed HTTP and isolated local Postgres databases on port 54339. |
| [`reviewContactJourney`](spec/reviewContactJourney.md) | A signed Friendship request, scoped staff review, and dry-run probe records against the review-to-contact rules. |
| [`mutualConsentJourney`](spec/mutualConsentJourney.md) | The review-to-contact flow, extended from separate yes replies through booking and the gateway receipt. |
| [`travelPresenceJourney`](spec/travelPresenceJourney.md) | Signed trip saves, exact expiry in the matching snapshot, and replay after app leave. |
| [`soloConciergeJourney`](spec/soloConciergeJourney.md) | Current Parks recommendations, age eligibility, and replay after catalog changes. |
| [`reviewedGroupJourney`](spec/reviewedGroupJourney.md) | A planned public hike through staff review, consent, and private cancellation in the ConsentNetwork harness. |
| [`memberRequestJourney`](spec/memberRequestJourney.md) | The request and review flow through the dry-run ConsentNetwork harness. |

The checker saves a minimal failing trace under `packages/test/counterexamples/` and
replays it on later runs. Product prose, historical sources, and action-based
flow models stay in `spec/product/` and `spec/models/`. The review ledger,
`spec/lock.json`, records product owner approval and goes with the spec. See
the [standalone stage definitions](SPEC.md#stages-of-pnpm-check).

The [Bombadil browser check](SPEC.md#exploring-the-page) builds peon.biz and
runs the actual signup page against the local platform API. A synthetic OTP
provider opens the browser in a confirmed session without sending a text.
Bombadil exercises consent, signup, and reloading the resulting membership.
A failed exploration is kept in `packages/test/__traces__/bombadil` for the next run.
Install Chromium first:

```bash
pnpm --dir .vibestack exec playwright install chromium
```

</details>

<details>
<summary>Design system commands</summary>

| Command | Purpose |
|---|---|
| `pnpm run design:build`, `pnpm run design:check` | Build the CSS from the brand tokens and check token contrast. |
| `pnpm run ui:gen` | Check the shared component catalog and story outputs. |
| `pnpm run ui:storybook`, `pnpm run ui:test` | Browse the shared components or exercise the component stories. |
| `pnpm --filter @thenetwork/ui run test:browser` | Exercise the component stories in Chromium with axe. |
| `pnpm run lint:ui` | Check design-system usage in the shared UI and the site app. |

</details>

<details>
<summary>Add a rule</summary>

1. **Find the story.** Find the requirement in the
   [product specification](spec/product/README.md) and the associated
   [flow model](spec/models/README.md).
2. **Write the rule and Quint.** Add one checkable sentence under its story.
   Put its type definitions, pure guards, transition, or property in the
   rule's `quint` block. Follow the [format reference](SPEC.md#writing-a-spec).
3. **Sync.** Use the [sync skill](.agents/skills/sync/SKILL.md) and
   `pnpm run check`. Run `pnpm run spec:sync` to publish the resulting
   TypeScript under `packages/core/src/generated/`.
4. **Wire the decision.** Call the generated function from the app's
   existing HTTP, storage, or service entry point. Exercise the story through
   that entry point when behavior depends on the surrounding shell.
5. **Review.** Compare each changed rule with its Quint, report open
   obligations, and leave sign-off to the product owner.

For a production example, follow [the member age rules](spec/memberAge.md)
through the generated `joinableAge` and `matchableAge` functions to
[the shared age policy](packages/core/src/policy.ts). The policy checks that
its input is a number, then calls the generated decisions.

Studio edits land in the projection under `runs/vibestack/`. Apply reviewed
changes in the `spec/` tree and restart Studio. The
[Studio guide](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/tools/vibestack/README.md#studio) describes the controls.

</details>

The [Vibestack toolchain](https://github.com/lalalune/vibestack) uses its upstream
[MIT license](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/tools/vibestack/LICENSE). Ask a maintainer about license terms
for The Network.
