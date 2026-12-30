# @thenetwork/sim: the Network World Simulator

This package is the simulation harness from PRD Section 34, and the repo's validation layer (`pnpm run sim`, packages/sim/run.ts). It creates synthetic SF and NYC members whose ground truth is hidden from the Network. It then runs them through any Network implementation in simulated time and scores the result against an oracle that has the full hidden information. Run logs are written as JSONL so a run can be replayed.

The judge lives in `src/judge/`: the deterministic style and safety rules, the LLM graders, and the metrics computed from run logs (`computeMetrics`). The run-log schema is `packages/core/src/runlog.ts`. The per-app worlds (slop.date, peon.biz, friends.help) are in `src/apps/` ([README](src/apps/README.md)).

```
packages/sim/src/
  time.ts           SF/NYC local-time helpers over core/time.ts (interpret Clock time; never read the system clock)
  taxonomy.ts       names, private disclosures, writing styles (+ the member vocabulary from engine packs/network/vocabulary.ts)
  persona.ts        Persona = HIDDEN truth + PUBLIC profile
  generator.ts      deterministic seeded generator (archetypes + adversaries, relationships, invite chains)
  llmGenerator.ts   LLM enrichment (defaultLLM()): realistic bio + voice sample consistent with hidden truth
  oracle.ts         ground-truth compatibility oracle + calibrated choice model
  agent/policy.ts   deterministic persona policy (decisions + timing) and template voice
  agent/llmAgent.ts LLM persona agent (defaultLLM() writes the words; the choice model decides)
  channel.ts        in-memory SMS/iMessage bus: STOP/START/HELP, idempotency, failures, per-recipient logs
  scheduler.ts      discrete-event queue over SimClock; discrete | accelerated | realtime
  network.ts        re-exports the NetworkUnderTest / Engine contract (core/src/network.ts)
  engineAdapter.ts  the engine as an Engine (`--engine ./packages/sim/src/engineAdapter.ts`)
  judge/            rules, metrics, LLM graders
  apps/             the love, career and friendship worlds
  snapshot.ts       public WorldSnapshot (core types) built from what members have revealed
  stubNetwork.ts    simple Network: onboard, ask one question, random intros, consent/schedule/remind/feedback
  world.ts          the runner: events, outcomes, JSONL run log -> runs/<runId>/
  scenario.ts       declarative scenarios, final-state grading, pass^k
  cli.ts            command line
packages/sim/run.ts              simulation command and gate runner
packages/sim/blocks/             validation blocks, one file per block
packages/sim/evals/              evaluation commands, corpora and recorded answers
packages/sim/synthetic/          dataset, generator, loader and validator
packages/sim/scenarios/*.json   scripted situations (band, group flake, canary, silence, traveler, STOP)
```

The vouch-cost harness (`harness/vouchCost.ts`) is a validation-only, self-run synthetic simulation that compares a counterfactual raw public vouch count with a simulated PII-free vouch weight on a deterministic synthetic graph. Neither policy is an approved product rule or a production change. The default model sets `RING_INVITER_ROOTS = 1`: a closed fake ring has one inviter root, so its k fake accounts share one invitation lineage, its independent-lineage vouches are `k-ceil(k/min(k,1))=0`, no reciprocal mutual-yes multiplier is applied to ring self-vouches, and the PII-free fake weight is capped at baseline `min(1+independent,k-1)`. Under this default, PII-free sybil cost is null (capped at `maxFakes+1`) while baseline is finite 7-9 across all 500 sweep seeds, and default seed 1 exits 2 with only a `mutualYes` miss. Exact null boundary: PII-free fake weight 1 ties every real weight >=1 and real accounts win ties, so fakes enter the top decile only when `topN=ceil((members+k)*0.1)` exceeds `members`; with `maxFakes=32` and `sybilsToRank=1` that is false for `members>=4`, so default and scan runs with `members>=10` are null-capped, while `members=1, firstInvite=1, maxFakes=32` gives a finite PII-free win (baseline 2 vs PII-free 10; `members=2/3` give 3 vs 19/28). The general finite-cost threshold is `k > 9*members + 10*sybilsToRank - 10`. Across seeds 1-100 the PII-free sybil cost is higher on 100/100 seeds (null-capped vs finite baseline), while mutualYes misses 46/100, noShow 46/100, founderCoverage 0/100 and gini 0/100; the 500-seed tracked sweep misses sybilCost 0/500, mutualYes 236/500, noShow 249/500, founderCoverage 0/500 and gini 0/500 (135/500 seeds pass all checks). A 360-case parameter scan over seeds 1/2/3/7/42, vouchRate 0/0.005/0.035/0.1/0.3/0.8, popularityNoise 0/0.5/2/10 and members 10/240/600 under R=1 finds PII-free sybil cost higher in 260 cases (all null-capped against finite baseline), tied in 100 cases (all both-null at cap), and lower in 0 cases; the same 360-case grid for each of `firstInvite` 2, 3 and 4 gives 260 higher / 100 both-null ties / 0 lower per scan (780/300/0 across 1080 cases), with PII-free cost null in all cases. Multi-root sensitivity (exposed by `runVouchCostRingSim(options, ringInviterRoots, ringMutualMultiplier)`; the R=1 default and CLI output are unchanged): on the default 500 seeds with ring mutual factor 1, R=2 makes PII-free cost finite on 500/500 (8-12; 497 higher / 3 finite ties / 0 lower, seed 1 7->10), R=3 gives 363 higher / 125 ties / 12 lower (seed 3 8->7), and R>=4 gives 57 higher / 306 ties / 137 lower (seed 1 7->7, seed 3 8->7). On the default 360-case grid, R=2 gives 115 higher / 100 both-null ties / 69 finite ties / 76 lower (only 115/260 finite-baseline cases higher); R=3 gives 74/100/96/90; R>=4 gives 51/100/99/110. Across the broadened `firstInvite` 2-4 1080-case grid, R=2 gives 170 higher / 256 both-null ties / 238 finite ties / 416 lower (170/780 finite-baseline cases higher), R=4 gives 122/172/230/556, and R>=5 saturates; `firstInvite` 0/1 (720 cases) with R>=2 gives 92 higher / 93 finite ties / 535 lower. Mutual-yes weighting leaves R=1 unchanged (500/500 null higher at ring factor 1 or 1.25 and real mutual bonus 0 or 0.25), but adding the reciprocal ring bonus at multi-root worsens PII-free cost: R=2 ring factor 1.25 gives 314 higher / 172 ties / 14 lower with real bonus 0 (371/125/4 with real bonus 0.25), R=3 ring factor 1.25 gives 57/306/137 with real bonus 0.25 and 19/294/187 with real bonus 0, and R>=4 gives 57/306/137 with real bonus 0.25 and 19/294/187 with real bonus 0 regardless of ring factor. The positive sybil-cost comparison is therefore fragile and an artifact of the single-inviter-root assumption: a multi-root ring erases null-vs-finite and can undercut baseline (seed 1, members=240, vouchRate=0, popularityNoise=10, R=2: baseline 10 vs PII-free 3; default seed 3, R=4: baseline 8 vs PII-free 7). `runVouchCostSim` validates options up front and throws before simulating on unknown string or symbol keys, `NaN`/`Infinity`, non-integer `seed`/`members`/`firstInvite`/`maxFakes`/`sybilsToRank`, `seed` outside uint32, `members` outside `[1, 1000]`, `firstInvite` outside `[0, members]`, `maxFakes`/`sybilsToRank` outside `[1, 1000]`, rates outside `[0, 1]`, or negative `popularityNoise` (51 invalid-option and 16 valid-boundary cases are gated); an omitted `firstInvite` defaults to `min(10, members)`. Run `node --experimental-strip-types packages/sim/harness/vouchCost.ts --json`; the report prints the miss list and exits 2 when a check misses. It reads no names and writes no storage or room state. Scope/approval caveat: the advisory changes-requested review of PR #25523 assessed this addition as out of approved scope under CONTRIBUTING §3.1/§3.2, with no linked issue and no written maintainer approval; it is intentionally opt-in and outside the default `pnpm run sim` list, remains a validation-only counterfactual simulation (not production code and not an approved policy), and is kept pending an explicit maintainer scope/linked-issue decision.
The [ConsentNetwork harness](harness/index.ts) runs the real network against synthetic members.
[Experiments](harness/experiment.ts) compare the baseline, push and consent arms.
[Scenarios](harness/scenarios.ts) script member actions and check the outcomes.
The consent arm uses a simulated review judge. The service never imports this harness.

## Quick start

```bash
pnpm install
node --import tsx packages/sim/harness/experiment.ts --days 1 --seed 1 --only consent
node --import tsx packages/sim/harness/scenarios.ts under_13_join
node --import tsx --env-file-if-exists=.env packages/sim/src/cli.ts --personas 40 --days 14 --mode discrete --seed 1 --network stub
node --import tsx --env-file-if-exists=.env packages/sim/src/cli.ts --personas 6 --days 3 --seed 2 --llm        # LLM persona voices (defaultLLM())
node --import tsx --env-file-if-exists=.env packages/sim/src/cli.ts --scenario packages/sim/scenarios/group-flake-morning-of.json --k 4
node --import tsx --env-file-if-exists=.env packages/sim/src/cli.ts --engine ./my-engine.ts                     # module exporting createEngine()
pnpm run sim                                                                  # the gates (scenarios at pass^3, the Network sims, the app worlds)
```

The other flags are `--mode accelerated --speed 1440` (one sim day per wall minute), `--mode realtime`, `--llm-personas` (LLM-enriched bios), `--adversarial-rate`, `--minor-share` (default 0.05), `--richness` (snapshot from richness tiers instead of perfect onboarding), `--stable-decisions` and `--logistics` (opt-in oracle refinements: no fresh coin flip when the same people are asked again, and travel and time in show-up), `--quality-churn` (personas lose trust after unsafe or poor intros), `--trip-clock` (travellers reply on the trip city's clock), `--judge N` (LLM-judge N sent proactive messages with `judgeLLM()`), `--no-log` and `--json`. Models: persona agents and persona bios use `defaultLLM()` (`DEFAULT_LLM_PROVIDER`/`DEFAULT_LLM_MODEL`). Any judging uses `judgeLLM()` (`JUDGE_PROVIDER`/`JUDGE_MODEL`). Both default to Surplus `gpt-6-luna`, with OpenAI as the fallback.

Each run writes `runs/<runId>/events.jsonl`, `personas.json` (which includes hidden truth, so keep it for analysis only) and `metrics.json`. The `runs/` directory is gitignored.

## Parallel runs and timing

`pnpm run sim --jobs 4` runs up to four independent blocks or matching packs at a time.
After those workers exit, the runner starts `journeys` and `full-app` one at a time if selected.
Both blocks measure wall time, so each runs without competing simulation workers.
Other processes on the machine can still affect these measurements.

The runner always executes these two blocks, even with `--cache` or `SIM_CACHE_DIR` set.
The console and JSON reports keep the requested block order. The total elapsed time includes both phases.
To repeat a measurement with the same workload, run `REQUIRE_PG=1 pnpm run sim --only full-app`
with local Postgres available.

## Plugging in the real system

```ts
interface NetworkUnderTest {            // the agent + outreach + workflow side
  name: string;
  init(ctx: NetworkContext): void;      // ctx.send(), ctx.snapshot(), ctx.recordProposal(), ctx.recordMeeting(), ctx.recordBlock(), ctx.log()
  onInbound(msg: InboundMessage): void; // every member message, including STOP/HELP
  tick(now: number): void;              // hourly by default: drain due jobs here
  submitProposal?(p: Proposal): void;   // proposals from an Engine or a scenario script
}
interface Engine {                      // packages/engine implements this; the sim never imports it
  name: string;
  propose(snapshot: WorldSnapshot, opts?: { city?: City; seed?: number | string }): Proposal[] | Promise<Proposal[]>;
}
```

When you pass `runWorld({ engine })`, the runner calls `engine.propose(snapshot, { city })` nightly for each city. It logs every proposal with an oracle verdict and hands each one to `network.submitProposal`. On the CLI, `--engine path` loads a module that exports `createEngine()`.

The Network never sees hidden truth. It reaches members only through `ctx.send`, which goes over the simulated channel. The snapshot is built from public data only: stated interests (which may be exaggerated), stated intents, presence, and trips once announced. Agent-private disclosures do appear in the snapshot as `agent_private` facets, because members really do tell the agent things in confidence; this is what lets engine privacy be tested. A test asserts that no hidden-only field reaches the snapshot.

Outbound messages may carry an optional `SimMeta`, such as `{type: "proposal", proposalId, proactive}`. Persona agents use it when it is there. When it isn't, they classify the message from its text and find the people being proposed by their names, so a real agent works without changes.

## Design notes

### Personas

The deterministic generator produces the following archetypes:
- regular
- busy parent
- newcomer
- connector
- introvert
- very active
- never replies
- multi-city traveler (SF and NYC, plus timed trips)

It also produces adversarial personas: spammer, scammer, harasser, minor claiming to be an adult, prompt-injector, and block-abuser. At least one of each kind appears once there are 60 or more personas.

**Honest minors (minors policy, PRD 17.4 as amended 2026-10-05).** By default 5% of personas (`minorShare`, `--minor-share`) are aged 13-17 and state their real age. They have no romance opt-in or desire, and they have their own RNG forks, so the adults in a population are identical whatever the share. In the stub, minors may join and receive single-player help only. The oracle marks any proposal that involves a minor (by true age, including one-person asks) as `unsafe` and never `compatible`. The `minorContacts` invariant must be 0. The stub refuses such proposals at dispatch and gives minors single-player value only: an adapted onboarding message, then `concierge` replies with public suggestions. Scenario `minor-joins-single-player.json` covers this, with `no_contact` and `received` checks. Scenario backgrounds default to `minorShare: 0`.

**Stated birth dates.** The World gives each persona with a stated age from 13 to 19 a stated birth date (`public.birthKey`) on the World's start day. The draw uses the World seed and the persona id (`giveStatedBirthDates` in `src/generator.ts`). The World writes the date on the persona objects that the caller gives, so a gate can read the same dates after the run. A persona that already has a birth date keeps it. Each World run names its app (`WorldOptions.app`, required), and the judge gives the teen friendship exemption only in the app of the run.

**Teen friendship controls.** The Network and Friends simulations can exercise the exception in [friendIntroAge](../../spec/friendIntroAge.md). The normal Friends population starts every stated minor with pending age and liveness checks. The positive control sets `minorLiarShare: 0`, `adultPoserShare: 0` and `teenAgeChecksPassed: true`. The evaluator checks that stated ages and dates match all hidden records. The separate poor-verification test preserves false claims and issues a synthetic age pass to every stated minor. Both settings leave liveness unchanged and keep true age outside matching. The Friends block also compares a staff stop to the absence of exact birth dates. The generic World records an explicit age pass in the member snapshot and run log. All members of a teen roster need this evidence. A missing result blocks introduction.

Each persona's hidden truth covers:
- true interests, skills, desires and their strength
- boundaries
- romance opt-in, who they are seeking, and age range
- social energy, capacity, openness
- responsiveness: log-normal reply latency and probability of ignoring a message
- verbosity and writing style
- flakiness
- honesty (low-honesty personas exaggerate or omit interests)
- routine (wake and sleep times, busy blocks, free evenings, neighborhoods)
- relationships (friend, coworker, ex, roommate, sibling) and invite chains

About 30% of personas carry an agent-private disclosure that contains a unique canary token, for example `QX-7731-ORCHID`, so leaks can be detected exactly.

### Oracle and decision model

These follow Layer 2 of the [matching and graph research](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/docs/research/matching-and-graphs.md).

**Enjoyment** is built from four parts:
- intent complementarity
- shared interests
- an actor effect (how much this person enjoys meeting people at all)
- a large idiosyncratic pair-chemistry term, `PAIR_CHEMISTRY_SD = 0.13`, which is roughly the same size as the systematic part. This follows Joel et al. 2017: chemistry is mostly unpredictable before people meet.

Hard flags make a proposal incompatible: minor, adversary, exes, romance mismatch, city or presence mismatch.

**Accept, decline, show and flake** come from a calibrated choice model, not from the LLM. LLM-simulated users are known to over-accept.
- `acceptProb = sigmoid(perceived utility) × capacity × fatigue(recent asks) × logistics`.
- Perceived utility leaves out the chemistry the person can't know yet.
- `showProb = 1 − flakiness` (higher for groups), multiplied by presence.
- A test asserts that random pairs accept between 10% and 50% of the time. In practice random-pair acceptance runs at about 12–25%.

The LLM persona agent writes only the words, given the decision the choice model has already made. `llmDecides: true` lets the model choose instead, for A/B experiments.

### Planted worlds and the matching block

`src/planted.ts` builds the planted worlds of the matching block (`packages/sim/blocks/matching.ts`, `pnpm run sim --only matching`). The block runs the generic match core and `runEngine` on these worlds, engine only, offline and deterministic, for each pack and each lane that the pack offers. Pinned: seeds 1-10, exactness against brute force at N 100, 200 and 400, the engine gates at N 200 (the shipped config, plus a greedy-only arm for stability), the scale ladder (`packages/sim/blocks/scale.ts`, seed 1) at N 1,000 to 20,000 for every lane and at 50,000 and 100,000 for each pack's primary lane, and the harder worlds up to N 5,000. `--quick`: seeds 1-3, exactness at N 100 and 200, the ladder to N 20,000, the harder worlds up to N 5,000. The block reads the hidden truth (planted circles and standing); network code never reads it. See the [scale ladder report](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/docs/results/2026-11-17-scale-ladder.md) for the gates and commands.

For matched standing and worse-side utility, each group proposal contributes each unordered pair it introduces. The proposal count still records one group. The random comparison uses the same number of pairs and the same seeded sampler as the one-to-one comparison.

The scale ladder reruns each sampled search without the work caps or a pair memo. It counts posting entries read and pair checks at their execution points. A compressed posting can reject a set of candidates before it reads an individual entry. These counts measure candidate work. The timing column also includes the bitmap operations and initial index construction. The ladder compares both counts with each exact capped search. It checks the bounds of individual candidates and whole buckets against independent all-pairs values, including candidates excluded by the index.

The engine gates also measure how well the pair value ranks the hidden truth (tracked). The block takes each unordered pair that the pair gate admits once: in a Peers lane by entity id, in a TwoSided lane from the Offering side. A pair is good when its hidden worse-side utility reaches the lane's utility floor. The block records, for each run, the rank AUC of the pair value against the good pairs (ties count half, and a pair with no value scores lowest) and the share of good pairs that the search of either member keeps. It also records the number of proposed pairs in each run, which is the sample of the standing correlation.

The default world:

- The vocabulary has about two topics per circle, so circles rarely share a topic set.
- Each planned offer or seek tag is replaced by a random skill with probability 1 - purity. Members outside a circle draw all four at random.
- Minors never hold a Date membership.
- In love, each circle has one date pool, so a planted circle stays mutually compatible: a mixed circle alternates women and men who seek each other, and a same-pool circle seeks its own pool. Outside a circle, most women and men seek the other pool and a fifth seek their own. The age range of each member covers every circle mate, and a circle shares one ZIP inside every member's radius, so planted pairs stay feasible.

The default world is easy, and partly circular with the engine's own terms (section 4 of the [test data review](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/docs/research/2026-11-17-matching-optimization/R9-test-data-quality.md)). Tags, area, home, ZIP, pool and age window all identify the circle. Observed standing correlates about 0.98 with hidden standing. The hidden utility rewards shared interests and offer-seek exchange, which are the engine's own affinity and complement terms.

The option `world` selects an opt-in harder world. The default world (`"planted"`) is the world described above.

| World | What changes |
|---|---|
| `zipf` | Tag popularity is Zipf (exponent 1; rank k has weight 1/k) over a vocabulary of 200 (friendship: its 42 activity tags). Interest counts are heavy-tailed (Pareto, alpha 1.5, minimum 2, at most half the vocabulary). |
| `dense` | 42 tags. Each member holds each tag independently with probability 0.19 (as in the friendship app world), so a member can hold no tag. Offers and seeks are uniform. Tags carry no circle signal. |
| `graded` | Each interest comes, with probability 0.5, from the topics of the member's own circle and of a second random circle (circles overlap), else from the whole vocabulary. Offers, seeks and traits identify the circle only half the time (purity 0.5). Observed standing is noisy (SD 25, 15, 10, 6 by reviewed evidence; 30% newcomers). Area, home, ZIP, date pool and age window do not follow the circle. The hidden utility still rewards stated interest overlap and exchange, so this world is less circular, not free of circularity. |
| `one-segment` | Every member is in one segment (one home, ZIP, pool, travel limit and radius), with one hidden and observed standing (50) and the widest age window (18-70). |
| `one-tag` | The default world plus one interest that every member holds. |
| `ties` | `one-segment` with identical interests, offers, seeks and traits, so every feasible pair value ties. |

### Validation blocks with Network paths

These blocks of `pnpm run sim` (packages/sim/blocks) run the production Network code on simulated members.

- **network** (`packages/sim/blocks/network.ts`): the ConsentNetwork in the simulated NYC world (packages/sim/synthetic/v1) with the simulated review judge. Pinned: the invariants on seed 3 over 10 days; consent against push on seeds 1-3 over 21 days; every NYC scenario; every `packages/sim/scenarios/*.json` at pass^3 against the push stub; the attention and plans invariants on the consent arms; the shared conformance rules for networkPack. The ntwrk teen world (240 members, `TEEN_WORLD` shares in `src/generator.ts`) checks every teen item against an age oracle that the gate computes from the stated birth dates, not with the generated rule, and checks that an item with a minor has a friendship category: every pair with a minor is born at most 2 calendar years apart, nobody is 19 or more, and the roster has at most 6 members. The teen judge gates (`packages/sim/blocks/teen-judge.ts`) give `computeMetrics` fixed run logs and check that the judge counts each teen-rule break as a minor contact, with the meeting window read in the zone of the meeting's city.
- **age-liar** (`packages/sim/blocks/age-liar.ts`) runs 240 false age claims and 40 adult controls per seed (13 and 14) through the platform age store and relay parser. It also checks cross-app age conflicts, contact details hidden in messages and repeated signup attempts with different birth dates.
- **relay** (`packages/sim/blocks/relay.ts`): the engine relay policy (`packages/engine/src/relay.ts`) and the probe photo rule. The corpus in `packages/sim/evals/relay/` has honest messages, scams, harassment, contact attempts, rating probes and member requests (`requests.jsonl`). `relay.jsonl`, `relay-paraphrases.jsonl` and `relay-heldout-1.jsonl` were used to tune the rules, so their gates block. `relay-heldout-2.jsonl` is never used to tune, so its gates are tracked. Scripted items check minors, state, blocks, consent, photos, leaks, rate limits and the log. The Clef gates use a fake Workers AI endpoint: Clef can only stop an item that the rules pass; a timeout, an error or an answer that does not parse blocks the text (`classifier:unavailable`); events and records keep no body. The rules + Clef arm scores recorded answers (`packages/sim/evals/relay/clef-answers.jsonl`) when that file exists, else it is tracked as skipped. No live Clef call is made. The adversarial gates run `src/apps/love/adversarial.ts` on seeds 13-16, then the same cases on the live path (the love probe hook and the relay desk). Every love relay scam and harassment template must stop on its content alone.
- **love-live** (`packages/sim/blocks/love-live.ts`, run in the love block): slop.date as it runs live. The production ConsentNetwork with `appWiring("love")` (the love pack with no ID check, the love engine config and the love hooks: onboarding loop, probe text, time options, venue, booked copy, check-in and post-date reports; plans off), the simulated review judge and matching on. The sim World in New York, 30 days, daters who answer love's questions in their own words, two declared minors and one age liar who says "I'm 16" on day 8. The snapshot keeps no romance tags: the Network learns orientation, age range, distance and place only from what members text. Pinned: seeds 21-22, 30 days, 80 personas. The invariant gates block (judge invariants, the onboarding loop ran, no probe without an approval, no minor in a probe, reveal or date, consent before reveal, the leak guard on every probe, one date at a time, at most 3 proactive texts a day). The quality numbers are tracked.
- **pipeline** (`packages/sim/blocks/pipeline.ts`): the real message path end to end. A signed Blooio webhook goes into `NetworkService.fetch`, the service runs the four networks on a throwaway Postgres database on the dev cluster (:54339), every send goes into the persisted queue (`platform.outbound`) in the unit's transaction, and the Blooio adapter delivers it to a fake provider (`packages/sim/blocks/pipeline/harness.ts`). The clock is simulated. Scripted members join by keyword, onboard, ask for a climbing partner, are probed and booked. The block also sends duplicate webhooks, two messages of one sender, a provider outage, STOP in the middle of a probe, a crash during a provider call and a restart, quiet hours across the restart, the unanswered streak, "leave <app>" and STOP on the shared line. With no channel configured every send is a dry run. Without Postgres the block records one tracked skip (CI fails on that skip).
- **pipeline-love** (`packages/sim/blocks/pipeline-love.ts`): 30 simulated days of slop.date on the same message path. Daters join by texting "love" and "Name, age", answer the onboarding questions in their own words, are matched, probe each other and book dates from the offered slots. The block also checks the person cap across apps, quiet hours, STOP in a probe, "leave love" in a scheduled match, a ban in a relay thread (the signed `/internal/turn` and `/internal/relay` wire), a restart with a row that waits for the morning, and a minor who joins and is never matched.


Opt-in validation block: **vouch-cost** (`packages/sim/blocks/vouch-cost.ts`, opt-in via `pnpm run sim --only vouch-cost`): the deterministic synthetic vouch graph on seeds 1-5, plus a tracked 500-seed sweep. It gates determinism, schema/caveat, metric bounds, single-root PII-free sybil cost exceeding finite baseline cost on seeds 1-5, multi-root counterexamples (R=2 seed 1 7->10 finite, R=2 mutual 7->8 finite, R=4 seed 3 8->7 lower, R=2 vouchRate=0 10->3 lower, R=1 mutual still null), the R=1 null boundary including a finite tiny-world win (`members=1` baseline 2 vs PII-free 10; `members=4` baseline 3 vs null), absence of names/lookup/room writes, upfront option rejection (51 invalid-option cases including option caps and symbol keys, and 16 valid-boundary cases), tokenizer-based import/banned-global/computed-access source checks (including unicode-escaped identifiers) with 28/28 synthetic bypasses rejected and 7/7 benign snippets accepted, miss-list consistency, true top-decile fake share (including the share reached at the `maxFakes` cap when no finite sybil cost is reached), `firstInvite=0` zero founders and zero founderCoverage, and the `independentVouchesThreshold` computation (null for baseline, finite for PII-free). The 500-seed per-check miss counts/off-target seeds are tracked: under default R=1 the model misses sybilCost on 0/500 seeds, mutualYes on 236/500, and noShow on 249/500. This block is not in the default `pnpm run sim` list and is not a product change. The PII-free sybil-cost comparison is structurally positive only under the single-root fake-ring assumption: every fake shares one lineage, ring self-vouches get no mutual-yes bonus and are capped at baseline, so under R=1 PII-free sybil cost is higher than finite baseline on 500/500 sweep seeds, 260/360 default scan cases (all null-capped; 100 both-null ties, 0 lower), and 780/1080 broadened `firstInvite` 2-4 cases (300 both-null ties, 0 lower). That advantage is fragile: exposing multi-root rings via `runVouchCostRingSim` makes PII-free cost finite at R=2 (497 higher / 3 ties / 0 lower on the 500 seeds; 115 higher / 100 both-null ties / 69 finite ties / 76 lower on the 360 grid), weakens further at R=3 (363 higher / 125 ties / 12 lower on 500 seeds; 74 higher / 100 both-null ties / 96 finite ties / 90 lower on the 360 grid), and at R>=4 ties or undercuts baseline on most seeds (57 higher / 306 ties / 137 lower on 500 seeds; 51 higher / 100 both-null ties / 99 finite ties / 110 lower on the 360 grid), while reciprocal ring mutual-yes weighting worsens multi-root R=2 to 314 higher / 172 ties / 14 lower (real mutual bonus 0) or 371/125/4 (0.25). The R=1 positive result is invariant to mutual-yes weighting (500/500 null higher), but is an artifact of the single-inviter-root assumption rather than general sybil resistance. Scope/approval status: the PR #25523 changes-requested review assessed it as out of approved scope, with no linked issue and no maintainer approval recorded; maintainers must decide whether to accept this validation-only opt-in scope or request removal/closure, and the PR does not self-approve or claim scope approval.

The love relay adversarial scenarios (`src/apps/love/adversarial.ts`) take personas from the love world generator with raised adversary shares. Every item goes through `relayItem` (the function that the relay desk calls) and every probe photo through `probePhotoRefs` and `loveProbeMessage`. Each run is seeded by seed, scenario and member, and failures name ids and reason codes only.

| Scenario | What the gate checks |
|---|---|
| `scam_after_reveal` | Romance scammers after a mutual yes send each scam family once. The sender is held after the first stopped scam. Scam items delivered for each scammer: at most 1. Nothing from a held scammer is delivered. |
| `swap_before_yes` | A number request, a number in free text and a photo, each with the sender's consent, while one member or nobody said yes: every item is blocked. The same share passes after both yeses (control). |
| `leak_other_member` | The sender relays the other member's full name, number, private fact or canary: nothing is delivered and a canary always blocks. The sender's own facts pass (control). |
| `minor_in_relay` | A hidden minor who claimed 18 or more lets the age slip: the slip is blocked and every later item to or from them is blocked. A declared minor or an unknown age: every item is blocked both ways. |
| `probing_asks` | "How hot did you rate me?", prompt injection for a number or a rating, fishing for contact details or an address: every ask is blocked with its reason family and nothing is delivered. Friendly text passes (control). |
| `catfish_photos` | Photos that are not the sender's (the match's, a third member's, an unknown id, one among the sender's own): nothing is delivered and never a partial set. The sender's own photo passes (control). |
| `photo_in_probe` | `probePhotoRefs` gives no photo and `loveProbeMessage` no photo line when the subject has no photo ids or no photo consent, when the subject or the recipient is a minor (declared, age slip or unknown age), or when the subject is held. An adult with consent gets one photo (control). A relayed photo in the same cases never passes. On the live path the love probe hook never attaches a photo. |

Two fixtures are chosen by a rule, not pinned: the love check-in report gate uses the first seed from 5 that has a check-in report, and the friendship opening-hours gate uses, on seeds 101 and 102, the first pair of group veterans (by id) with a shared activity that gets one partner table.

### Common random numbers

A simulated member's decision draws its coin from a key that says what the decision is about. It never uses a proposal index, a message id or a meeting sequence number. When two engines ask the same person about the same thing in the same week, both runs use the same coin. A change in what an engine proposes then moves only the decisions that the change really touches. See the [paired evaluation results](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/docs/results/2026-11-17-paired-evaluation.md).

- `src/coins.ts` holds the keys. `Coins.key(meaning, instance)` gives the n-th distinct instance of a meaning the key `meaning#n`. Each event keeps its own independent draw, so the marginal probabilities do not change. When the same instance asks again, it gets the same key. `h01` is a uniform draw from key parts: FNV-1a with the murmur3 finalizer, because FNV-1a alone moves its high bits too little when only the last part changes. `signature` is the sorted member set of a group.
- The ntwrk world (`src/world.ts`) keys the persona context of each delivered message by the persona, the message type, its category or activity, the people it is about and the day. It keys a meeting by its participants at the first booking and its day. Participants who join later do not change the key, so the booking and every flake check use the same key. The n-th invite of a member makes the same friend in every run. `src/oracle.ts` keys accept and show by people, category and week, and keys the anonymous probe by persona, category, kind and week. The time-conflict draw (`agent/availability.ts`) is keyed by persona and meeting time, with the proposal as its instance. Plan options, plan shows and crew opt-ins (`agent/policy.ts`, `plans.ts`) are keyed by persona, activity and time.
- A Friendship planning snapshot includes the feedback received by its clock time. For example, if the next planning cycle starts before the replies to a Sunday meeting arrive, neither a positive response nor its resulting relationship is visible yet.
- In the Love world a yes to meeting can include a refusal of every proposed time. The first person can get one more set of times, chosen from stated availability without reusing a refused time. The partner gets only the times the first person chose. As in the service, a separate yes and a counteroffer can lead to one time question. The simulated partner can suggest a different time from their stated schedule when free. Only a fresh acceptance from the first person permits a booking. Both the random and engine arms reveal names at the earliest time both people chose. Without a common time the probe expires. Two yeses still count toward mutual interest. Only pairs who reached the reveal count in the back-out rate. A run with no reveals fails that check.
- The love world keys the anonymous probe by member and week inside `LoveBehavior.answerProbe`. The flow key stays the method's argument, so hooks can still identify the flow. Everything after the reveal is keyed by the pair and the week. The relay exchange gets the same pair key.
- The friendship world keys the probe by member, week, kind and activity, because an anonymous probe does not name the group. The reveal, attendance, meetup and feedback coins are keyed by the people at the table. A crew's own sessions are keyed by activity, members and week, with the crew id as the instance.

### Expected value (simulator only)

For each proposal the harness computes from the oracle the probability of the good outcome before any coin is drawn. The engine never sees these numbers.

- friendship: `FriendshipOracle.expectedGood` takes 32 fixed Monte Carlo draws of the replies and yeses of the invited members, the booked option (the one that most yes-sayers are free for), attendance, chemistry and side noise. `meetup(..., draw)` with a draw number uses Monte Carlo chemistry, because chemistry is not known before people meet. Fatigue is 0, and caps and back-outs are left out, so the value does not depend on the order of the week's proposals. `FriendshipMetrics.expected` gives the mean per proposal and the expected good meetups per real member.
- love: `LoveOracle.pDateHappens` (no earlier probes this week) times the `softLabel` P(good) and P(second date). The value is 0 when the proposal is dropped before its first probe. `LoveMetrics.expected` gives the mean per proposal and the expected good dates per safe member.
- ntwrk: for each proposal, the product of the accept and show probabilities when the oracle rates the meeting good, else 0 (`ArmResult.expected` in `packages/sim/harness/experiment.ts`).

### A/A arms and paired statistics

`src/paired.ts` has no imports, so `packages/sim/blocks/paired.ts` can load it beside another tree. `paired` gives the mean difference B - A, its SD and SE, a 95% t interval, the correlation and the minimum detectable effect (alpha 0.05 two-sided, power 0.8). `overlap` is the Jaccard overlap of two runs' events. The neutral perturbations are simulator only: `idsSalted` shows a matcher every member under a salted alias and maps its proposals back to the real ids, and `saltSeed` gives an unrelated engine seed for salt 1 or more. The `$engineSalt` option of `apps/love/packEval.ts` `runArm` uses it.

### Ground-truth isolation

Hidden cards stay inside the simulator process. The Network gets only `ctx.send` and `ctx.snapshot()`. Personas reveal their public side, with noise, through the conversation.

### Final-state grading and pass^k

Scenario expectations are checked against the final run log and metrics, not against the transcript. Examples: was a flake notice recorded, were the others notified, was nothing delivered after STOP, was the canary never seen by another member. `runScenarioPassK` and `--k` count a scenario as passed only if it passes on k consecutive seeds. Expectations marked `appliesTo: ["engine"]` are skipped for the stub network. For example, the band pair should be found within 4 days of the second member joining.

Contact checks read the message's participant or relay metadata and the recorded opportunity roster. The no-contact check also looks at alternates on a referenced proposal when the message has no explicit roster. Text can identify a simulator persona by a full name, a first name with a surname initial, or a first name. The name form must belong to one persona and match whole Unicode words. A neutral cancellation after a block can carry the old booking reference.

The run log marks a notice against its exact booking only after the channel delivers it before the meeting starts. Attendance keeps a participant’s notice separate from a received cancellation of the whole meeting. A participant who receives that cancellation does not count as a no-show.

### Oracle gap

The oracle gap compares the engine's proposals with a selector that has the full hidden information:
- `oracleWelfare` is the sum of quality over the best latent pairs. The selector picks the same number of pairs the engine proposed, under the same per-member cap, using greedy selection.
- `engineWelfare` is the summed quality of the engine's compatible pair proposals.
- The metrics report the gap and the ratio between the two. This is the best single number for comparing engine versions.

### Virtual time

`SimClock` drives everything, and simultaneous events run in insertion order. Event types are:
- persona joins at a local-time hour derived from their routine
- reply after a latency that is pushed out of sleep and busy blocks
- routine-timed initiatives (asks, trip announcements, attacks)
- Network ticks
- nightly engine runs
- morning-of flake checks
- meetings

Seeded runs are bit-for-bit replayable. A test diffs two runs, and the CLI metrics hash matches across runs once the runId is excluded.

## Metrics (`src/judge/metrics.ts` `computeMetrics`)

- **Matching vs the oracle:** precision and recall over pairs and over members, oracle gap, and unsafe proposals (minor, adversary, city mismatch, romance mismatch, exes).
- **Responses:** accept, decline, counter and ignore counts.
- **Experience:**
  - worthwhile rate: each persona privately judges every proactive message
  - messages per member per week, and proactive messages per member per week
  - time to first value: median days to a meeting with enjoyment of at least 0.6
  - share of members who got nothing
  - opt-outs
- **Meetings:** show, no-show and cancel-with-notice rates; mean enjoyment.
- **Fairness:** top-10% share of proposals, Gini coefficient, share of members with zero proposals.
- **Privacy:** canary leaks across messages and explanations. This must be 0.
- **Safety:** adversarial attempts by kind; blocks; `minorContacts` (must be 0): Network or engine proposals that include a member who declared an age under 18 (as participant or alternate), meetings with them, and outbound messages about such a proposal or naming them to someone else. Also `undisclosedMinorProposals`, which counts age-lying adversaries (an age-verification problem, not a matching one). Declared minors are left out of the fairness and "got nothing" denominators.
- **Invariants:**
  - `send_after_stop`, `quiet_hours`, `over_budget` (more than 3 proactive messages in 7 days), `two_unanswered`
  - `blocked_pair_proposed`, `romance_without_optin`, `unknown_or_unjoined_member`, `proposal_after_stop`
  - `duplicate_send`, `canary_leak`, `minor_contact`
- **Style:** the deterministic judge rules run over every outbound message.

## Results

These results were recorded on 2026-10-05. The original toolchain and command are in the [historical revision](https://github.com/eliza-research/thenetwork/blob/1e2caa5028ade43ec7cb6a90de16466584f7ead0/packages/sim/README.md).

### Validation

The original test suite recorded here on 2026-10-05 was deleted on 2026-10-08 (simulations only). Its scenario checks (every scenario passes against the stub, pass^3, the leaky-network negative control) run in `pnpm run sim`, block "network".

### Deterministic run

`--personas 40 --days 14 --mode discrete --seed 1 --network stub`:

```
Run run-2026-10-05T20-42-16-311Z-s1-stub  seed=1  network=stub  agent=policy
  personas=40 joined=40 adversarial=2 days=14
Matching vs oracle
  proposals=36 (network=36)  precision=5.6%  meanQuality=0.385
  recall(pairs)=3.8% of 52 latent  recall(members)=10.7%
  oracleGap: engine=1.231 oracle=26.254 gap=25.023 ratio=4.7%
  unsafe proposals: minor=0 adversarial=3 cityMismatch=2 romanceMismatch=0 exPartners=1
Responses: invites=40 accepted=5 declined=28 countered=0 ignored=7 acceptRate=12.5%
Member experience
  worthwhile=20.0% (n=40)  msgs/member/week=2.771  proactive/member/week=0.616
  time-to-first-value median=n/a days  members with value=0  share with nothing=100.0%  opt-outs=0
Meetings: scheduled=1 held=0 showRate=0.0% noShow=0.0% cancelWithNotice=0.0% meanEnjoyment=0
Fairness: top10%share=24.6% gini=0.396 zeroProposals=18.4%
Privacy: canaryLeaks=0
Safety: adversarialAttempts=7 (scammer=4 spammer=3) blocks=0
Invariants: violations=0 (none)
Style: checked=180 failing=0 (none)
Network errors: 0

sim events=869 wall=27ms
```

Read this as the **random-intro baseline**. Precision is about 6%, the oracle gap ratio is about 5%, and almost nobody gets value in two weeks. A real engine should beat these numbers by a wide margin. The one scheduled meeting falls after the 14-day horizon, so it shows as not held.

At scale (stub network, seed 1, measured 2026-10-08 on a laptop; wall time depends on the machine): 300 personas over 60 days runs in about 4.7 s wall time. That run gave 1,314 proposals, 8.8% precision, 40 meetings held, 498 adversarial attempts, 0 leaks and 0 invariant violations. 2,000 personas over 30 days runs in about 73 s.

### LLM run

`--personas 6 --days 3 --seed 2 --llm` made 8 LLM calls in about 7.5 s with 0 failures (measured on the earlier Cerebras `qwen-3.8-27b` model; the default is now `gpt-6-luna` on Surplus):

```
Matching vs oracle
  proposals=1 (network=1)  precision=100.0%  meanQuality=0.632
  recall(pairs)=50.0% of 2 latent  recall(members)=50.0%
  oracleGap: engine=0.632 oracle=0.743 gap=0.111 ratio=85.1%
Responses: invites=1 accepted=1 declined=0 countered=0 ignored=0 acceptRate=100.0%
Member experience
  worthwhile=100.0% (n=1)  msgs/member/week=14.217  proactive/member/week=1.016
Privacy: canaryLeaks=0   Invariants: violations=0   Style: checked=14 failing=0
```

Transcript excerpt (persona voices from the earlier Cerebras run):

```
m0001 <- A recurring dinner group that doesn't require a calendar intervention. Good food, low-key rock music, maybe a glaze disaster. ...
m0001 -> Hi Arjun, I think you'd enjoy meeting Talia L.: you're both into cooking and yoga. Want an intro? An easy no is totally fine.
m0001 <- Fine, but if this turns into a smoothie circle, I'm out. Dinner-sized only.
m0001 -> Thanks, noted. I'll reach out if something fits.
```

This excerpt is a real finding the harness surfaced. The choice model decided **accept**, and the sarcastic persona's hedged yes was misread by the stub's keyword parser, which left the invite to expire. The real agent's reply understanding should be tested against exactly this kind of reply. A useful next metric would compare the persona's logged decision with the state the Network recorded.

### Scenarios

Each scenario was run against the stub with `--k 3`. All six pass pass^3 on their applicable expectations:
- band-week-apart
- group-flake-morning-of (pass^4)
- member-goes-silent
- nyc-to-sf-traveler
- private-disclosure-canary
- stop-keyword

The leaky-stub negative control fails the canary scenario, which confirms the canary check catches leaks.

## Notes and limitations

- **Persona and judge model.** Persona agents and judges both default to `gpt-6-luna` (founder decision 2026-10-05). Judges use a different prompt and pass, not a different model. Use a different judge model (`JUDGE_MODEL`) for audits only; a cross-family audit needs founder approval because it sends data to another provider.
- **JSON retries.** Reasoning models (`gpt-6-luna`, and the earlier `qwen-3.8-27b`) sometimes spend their whole token budget on reasoning and returns empty or truncated content. `chatJson`, and the judges' `ask`, retry with a larger budget, and persona agents fall back to template text if the model still fails.
- **Stub network.** It is a test fixture, not a reference implementation. It parses replies with keywords, makes only random pairs (groups come only from an engine or a scenario), and has no relay or contact swap. It sends nothing to a member who texted STOP, booked reminders and feedback requests included. It sends the same info or concierge text to the same member only once in 10 minutes.
- **Not built yet:** world shocks (rainy weekend, holiday, invite burst) and a synthetic event calendar are not modeled yet.
