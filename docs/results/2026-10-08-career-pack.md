# peon.biz on the shared engine: hiring world, careerPack and the gate simulation (2026-10-08)

Historical record. The [original revision](https://github.com/eliza-research/thenetwork/blob/1e2caa5028ade43ec7cb6a90de16466584f7ead0/docs/results/2026-10-08-career-pack.md) retains the commands and toolchain used for the observations. Updated command spellings here describe the current project where the same entrypoints exist.

peon.biz (app id `career`) is hiring. It runs locally only (PRD 40.6). This report covers:

- the simulated hiring world, now in `packages/sim/src/apps/career/` (formerly `packages/sim/src/apps/career/`);
- the app pack in `packages/engine/src/packs/career/`;
- the simulation that tests whether the pack's matches go well.

Branch `engine/career` (worktree the `thenetwork-career` worktree), based on `origin/main` @ `d8d339c`. Not pushed.

- **No LLM calls.** Every test and run used empty API keys and no `LIVE_TESTS`.
- **No core or engine type changes.** Every change lives in `packs/career/`, the career world, new tests and this document, plus one small additive engine fix in iteration 2 (`policy.ts`).
- **networkPack goldens** pass (fast tier and `GOLDEN_FULL=1` full tier) and are byte-identical.
- **Typecheck:** `pnpm exec tsc --noEmit -p .` is clean.
- **Validation:** the `pnpm exec vitest run` suites quoted in the original runs were removed in the cleanup; validated by `pnpm run sim`.

This document keeps the official gates and iteration 3 in full. Iterations 1 and 2 are summarized under "Earlier iterations"; their full text is in git history at commit `16cde70` (`git show 16cde70:docs/results/2026-10-08-career-pack.md`).


## Official gates (adopted 2026-10-08)

The founder adopted the replacement gates proposed in iteration 1 (section 6) and iteration 2 (I2.5). They are the official launch gates for peon.biz, implemented in `packages/sim/src/apps/career/gates.ts` (`officialGates`) and declared in `careerPack.metrics.gates`. The CLI prints them for any arm (`--gate-arm`). Each compares the pack with the keyword job board and the hidden-truth oracle **on the same seeds**:

| # | Official gate | Why |
|---|---|---|
| 1 | Hires ≥ 0.9x keyword, with ≤ 1/5 of its intros | Hires are supply-limited in a 400 x 80 pilot (the oracle reaches about 1.2x); career must not lose hires while cutting volume |
| 2 | Hires ≥ 0.8x oracle | Distance to the upper bound |
| 3 | Interviews per hire ≤ 0.75x keyword | Recruiter and candidate time (relative: the absolute ≤ 12 passes trivially at pilot scale) |
| 4 | 90-day retention within 2 points of keyword, or better | Retention is about 95-98% in every arm; the SE is about 1.5 points |
| 5 | Under-applied hires ≥ 0.9x keyword, and a Gini of applications per job below keyword's | Non-inferiority on under-applied roles, plus less concentration |
| 6 | Impact ratio ≥ 0.8 for every sealed group at the automated stage (pooled over seeds) | Four-fifths rule at the stage the tool decides |
| 7 | Median reach per scam employer that got an intro ≤ 1 | The domain research's scam gate (B5) |
| 8 | Minors matched = 0; unverified-employer intros = 0; intros to jobs without a pay range = 0 | Core and PRD 40.8 |

**Historical gates** (the first proposal, kept for the record and printed beside the official ones):

- hires ≥ 2x keyword;
- interviews per hire ≤ 12;
- retention ≥ keyword;
- impact ratio ≥ 0.8;
- scam reach ≤ 1 per seed;
- under-applied ≥ 1.5x keyword;
- 0 minors.

The 2x and 1.5x gates are above what the oracle reaches in this world.

**Current status (Iteration 3, held-out seeds 13-16): every official gate passes.** Checks after rebasing onto `origin/main` at the time: `pnpm exec tsc --noEmit -p .` was clean, and the engine and worlds test suites gave 421 pass, 0 fail (now validated by `pnpm run sim`). No LLM calls. Gate 3 passes at its threshold: 0.748, against 0.750 on the tuning seeds 1-12. The historical 2x hires and 1.5x under-applied gates still fail.

## Earlier iterations (summary)

- **Iteration 1 (tuning seeds 1-4, held-out 5-8, 400 candidates and 80 jobs per city, 8 weeks):** careerPack made 45.3 hires per seed against the keyword job board's 47.8 (0.95x) with 1,555 intros against 16,729, 75% of intros qualified (keyword 12%), 4.3 interviews per hire (keyword 6.5), scam reach 1.0 per seed (keyword 25.5), 0 unverified-employer and 0 no-pay-range intros, impact ratio 0.96 pooled. It failed the historical 2x hires and 1.5x under-applied gates, which the oracle (1.09x) cannot reach either.
- **Iteration 2 (world v2 with the attention costs of volume, the new-employer limit and an engine exposure-floor fix; held-out seeds 9-12):** hires 40.5 per seed against keyword 41.3 (0.98x) with 1,343 intros against 15,872; oracle 1.18x keyword. On tuning seeds 1-8: 1.06x keyword hires and 1.36x under-applied hires. The replacement gates were proposed here; interviews per hire missed narrowly (0.77x keyword).
- Full text of iterations 1 and 2 (world model, calibration, pack design, tuning, ablations, bias audit, domain grounding, commands): git history at `16cde70`. The world parameters cited as "I2.1" below are there.

## Iteration 3: deadline-aware pacing (tuned on seeds 1-12, held out on seeds 13-16)

The founder adopted the replacement gates (above). The branch was rebased onto `origin/main` (`70c988b`, which includes the career merge `6a62e55`, the LA type fix `3df1d3d` and lovePack iteration 2). Then:

- the official gates went into code (`gates.ts`, `careerPack.metrics.gates`, the CLI);
- the pack got deadline-aware pacing.

### I3.1 What changed

**World.** Employers state a fill-by date at job intake: posting date + 8, 6 or 4 weeks by urgency, the same deadline the world enforces. It is in the snapshot as `career:fill_by:<epoch day>` (matchable), grounded in domain research B6 ("interview steps and timeline"). Fills through other channels (4% a week) stay invisible.

**Pack (`selection.ts`).**

- **closeness** = 1 - weeks left before the fill-by date / 8, clamped to [0, 1]. The window is 8 weeks because a pipeline takes 2-3, so a 4-week urgent role starts at closeness 0.5.
- **Larger, sooner slates.** A role's yes-slate target is (2 + openings) x (1 + closeness), with the maximum raised from 5 by up to 4. A role close to its date therefore gets more probes in its first week, not only near the end.
- **Urgent verified roles on the new-employer limit** get 10 probes a week (split across the company's open seats) instead of 3. Urgent means urgency 3.
- **Not adopted:** a selection-value lift for deadline closeness (`pacingLift`). It did not help on seeds 1-8 or 1-12, and stays 0.

### I3.2 Tuning (seeds 1-12, pack only, mean hires; the paired SE is about 0.3-0.5)

| Config | Hires | Interviews per hire | Intros | Zero-intro | Impact | Scam reach per seed, 1-12 |
|---|---:|---:|---:|---:|---:|---|
| Iteration 2 pack (no pacing) | 41.1 | 4.09 | 1350 | 29.9% | 0.94 | 0,0,0,0,0,1,0,0,0,0,0,1 |
| deadline lift 0.1 / 0.2 (4-week window) | 40.8 / 41.1 | 4.15 / 4.08 | 1352 | 29.8% | 0.95 | same |
| slates x(1 + 0.5 x closeness), max +3 (4-week window) | 41.2 | 4.12 | 1411 | 28.9% | 0.95 | same |
| slates x(1 + closeness), max +4, 8-week window | 42.0 | 4.12 | 1537 | 27.1% | 0.96 | same |
| urgent relaxation only (10 probes) | 42.4 | 4.05 | 1371 | 29.6% | 0.94 | 0,0,0,0,1,1,0,0,1,0,0,1 |
| urgent relaxation 10, urgency ≥ 2 | 42.8 | 4.09 | 1405 | 29.0% | 0.95 | 0,0,0,0,1,2,0,0,1,0,0,1 |
| **8-week slates + urgent relaxation 10 (adopted)** | **42.9** | 4.11 | 1577 | 26.5% | 0.96 | 0,0,0,0,1,1,0,0,1,0,0,1 |
| the same, with deadline lift 0.3 and slates x(1 + 2 x closeness), max +6 | 42.3 | 4.23 | 1710 | 24.8% | 0.96 | 0,0,0,0,1,0,0,0,1,0,0,1 |

**Paired against the iteration-2 pack on seeds 1-12.**

- The adopted pacing gained in 10 of 12 seeds and lost in 1. The per-seed differences were 0, +4, +2, -1, +2, +3, +4, 0, +1, +3, +1, +3: a mean of **+1.8 hires per seed**.
- The slates alone gave +0.9.
- **The cost of the urgent relaxation:** scam reach went from 0 to 1 in seeds 5 and 9. The median reach per scam employer is still 1, and the worst seed is still 1.
- Relaxing urgency-2 roles too reached 2 in one seed, so it was not adopted.

### I3.3 Held-out results (seeds 13-16, world v2)

| Metric (mean ± SE) | keyword | keyword-3 | greedy-popular | oracle | **career-pack** | pack, no pacing |
|---|---:|---:|---:|---:|---:|---:|
| Intros delivered | 16073 | 11615 | 12702 | 2756 | 1625 | 1396 |
| Qualified share of intros | 12.1% | 13.9% | 13.7% | 35.6% | 73.9% | - |
| Reply rate | 33.0% | 47.0% | 35.8% | 55.2% | 58.3% | - |
| Interviews | 228 | 220 | 218 | 143 | 181 | - |
| **Hires** | 43.3 ± 3.8 | 45.5 ± 4.7 | 40.3 ± 4.0 | 50.0 ± 4.4 | **45.3 ± 3.5** | 43.3 ± 4.2 |
| **Interviews per hire** | 5.32 | 4.93 | 5.45 | 2.90 | **3.98** | 3.98 |
| Recruiter hours per hire | 14.3 | 14.2 | 15.1 | 8.3 | 10.9 | - |
| Applications ghosted / lost to a closed role | 446 / 351 | 345 / 456 | 466 / 295 | 85 / 108 | 85 / 108 | - |
| **90-day retention** | 95.7% | 95.7% | 96.7% | 98.5% | 97.5% | 97.4% |
| Quality of hire | 0.668 | 0.678 | 0.683 | 0.725 | 0.703 | - |
| Gini, applications per job | 0.527 | 0.529 | 0.535 | 0.488 | 0.521 | 0.50 |
| Candidates with zero intros | 0% | 0% | 0% | 19.4% | 25.4% | - |
| **Under-applied hires** | 7.0 ± 2.1 | 7.5 ± 2.2 | 6.5 ± 1.8 | 9.8 ± 1.4 | 7.3 ± 1.7 | 7.3 |
| Impact ratio, automated (min) | 1.00 | 1.00 | 1.00 | 0.84 | 0.88 | - |
| Scam reach (max per scam employer) | 53.3 (20.0) | 24.8 (13.0) | 82.5 (34.3) | 0 | 0.3 (0.3) | 0.3 |
| Unverified / no-range intros | 1320 / 1131 | 773 / 840 | 1162 / 904 | 0 / 137 | 0 / 0 | 0 / 0 |
| Minors matched | 0 | 0 | 0 | 0 | 0 | 0 |

**Per seed (13, 14, 15, 16).**

| Arm | Hires | Under-applied hires |
|---|---|---|
| pack | 36, 53, 45, 47 | 6, 10, 10, 3 |
| keyword | 35, 53, 41, 44 | 5, 11, 10, 2 |
| oracle | 38, 49, 56, 57 | - |
| pack, no pacing | 32, 52, 43, 46 | - |

- **Pacing is +2.0 hires per seed on held-out data,** positive in all 4 seeds.
- The one scam that slipped verification without a cue (seed 15) reached 1 candidate.

### I3.4 Official gates on held-out seeds 13-16

| Official gate | career-pack | Pass | Tuning 1-12 |
|---|---:|---|---|
| Hires ≥ 0.9x keyword with ≤ 1/5 of its intros | 1.05x, intros 0.10x | pass | 1.08x, 0.10x: pass |
| Hires ≥ 0.8x oracle | 0.91x | pass | 0.89x: pass |
| Interviews per hire ≤ 0.75x keyword | 0.748x | pass (at threshold) | **0.750x: FAIL by 0.0004** |
| 90-day retention within 2 points of keyword | +1.8 pt | pass | +0.2 pt: pass |
| Under-applied hires ≥ 0.9x keyword, and Gini below keyword's | 1.04x; 0.52 vs 0.53 | pass | 1.24x; 0.53 vs 0.55: pass |
| Impact ratio ≥ 0.8 at the automated stage | 0.96 pooled (worst seed 0.84) | pass | 0.96 (worst 0.80): pass |
| Median reach per scam employer ≤ 1 | 1 (one scam employer got intros; reach 1) | pass | 1 (n = 6, max 1): pass |
| Minors 0; unverified-employer intros 0; no-range intros 0 | 0; 0; 0 | pass | pass |

**Historical gates, held-out:**

- hires ≥ 2x keyword: **1.05x, FAIL**;
- interviews per hire ≤ 12: 4.0, pass;
- retention ≥ keyword: 97.5% vs 95.7%, pass;
- impact ratio ≥ 0.8: 0.96, pass;
- scam reach ≤ 1 per seed: worst seed 1, pass;
- under-applied ≥ 1.5x keyword: **1.04x, FAIL**;
- minors 0: pass.

**Gate 3 is a coin flip at the threshold.** The pack's interviews per hire (about 4.0) are set by the interview economics, not by pacing: 3.98 with and without pacing. Pacing adds hires *and* interviews. The SE on the ratio is about 0.05. A future world change or seed set can move it either way. The pack's only lever on it is sending fewer, better-evidenced candidates, which costs hires.

**Variants on held-out data**, all against the official gates:

| Variant | Hires | Ratio to keyword | Interviews per hire ratio | Gates |
|---|---:|---:|---:|---|
| no pacing | 43.3 | 1.00x | 0.75x | All pass. Scam median 1. |
| pacing slates only | 43.8 | 1.01x | 0.76x | **Interviews-per-hire gate fails** |
| no new-employer limit | 46.0 | 1.06x | 0.75x | **Fails the scam gate:** the one slipped scam reached 3 |

### I3.5 Ablations and bias audit (held-out seeds 13-16)

| Arm | Hires | Intros | Gini | Zero-intro | Under-applied | Automated impact | Scam reach |
|---|---:|---:|---:|---:|---:|---:|---:|
| career-pack | 45.3 | 1625 | 0.52 | 25.4% | 7.3 | 0.88 | 0.3 |
| no congestion control | 45.8 | 2519 | 0.60 | 18.0% | 7.8 | 1.00 | 1.3 |
| exposure floor on | 42.0 | 1530 | 0.52 | 21.2% | 7.3 | 0.92 | 0 |
| pack + proxy screen (graduation year) | 40.5 | 1399 | 0.53 | 34.7% | 6.5 | **0.71** (caught) | 0 |
| no employer checks | 47.8 | 1732 | 0.50 | 24.2% | 7.3 | 0.89 | 1.3 |

**Bias audit (pack, pooled over 13-16):**

| Stage | sex | race | age 40+ | disability | caregiver | sex x race |
|---|---:|---:|---:|---:|---:|---:|
| **offered given assessed (automated, gated)** | 0.99 | 0.98 | 0.96 | 0.98 | 0.98 | 0.96 |
| offered given active | 0.94 | 0.93 | 0.99 | 0.98 | 0.98 | 0.89 |
| applied given offered | 0.99 | 0.91 | 0.98 | 0.97 | 1.00 | 0.78 |
| employer yes given read | 0.99 | 0.95 | 0.94 | 1.00 | 0.99 | 0.98 |
| offer given interviewed | 0.99 | 1.00 | 0.91 | 1.00 | 0.91 | 0.86 |
| hired given active | 0.89 | 0.67 | 0.88 | 0.59 | 0.86 | 0.53 |

**Hire-stage ratios are noise-dominated.** Disabled candidates were hired at 3.7% vs 6.3%: n = 244, about 9 hires. Race c was hired at 4.8% vs d's 7.1%. The automated stage is ≥ 0.96 for every group.

### I3.6 Remaining risks

- **Relaxing the new-employer limit trades scam exposure for hires.** On these 16 seeds, the one or two scams per seed that pass verification without a cue each reached at most 1 candidate. If scammers learn to claim urgency, the relaxation is the first thing to revisit: it applies only to urgency 3, which the employer states themselves.
- **Interviews per hire sits at the gate's threshold** (I3.4).
- **Assumptions:** the world's deadlines, fatigue, trust and recruiter-time parameters (I2.1), the relay screen's recall (0.7), and the cue rates.

### I3.7 Commands

Validation on the current tree is `pnpm run sim`. The career CLI moved to `packages/sim/src/apps/career/cli.ts`.

```bash
# Held-out (official + historical gate tables printed for the pack)
OPENAI_API_KEY= SURPLUS_API_KEY= CEREBRAS_API_KEY= node --import tsx --env-file-if-exists=.env packages/sim/src/apps/career/cli.ts --seeds 13-16 --arms keyword,keyword3,greedy,oracle,pack --impact
# Tuning seeds
OPENAI_API_KEY= SURPLUS_API_KEY= node --import tsx --env-file-if-exists=.env packages/sim/src/apps/career/cli.ts --seeds 1-12 --arms keyword,oracle,pack
# Variants against the official gates
OPENAI_API_KEY= SURPLUS_API_KEY= node --import tsx --env-file-if-exists=.env packages/sim/src/apps/career/cli.ts --seeds 13-16 --arms keyword,oracle,no-pacing --gate-arm no-pacing
# Pacing sweep: the tune.ts script was removed in the cleanup (it ran overrides such as
# '{"congestion":{"pacingSlate":0,"pacingExtraMax":0,"probationUrgentProbes":3}}' on seeds 1-12)
```

## Commits (`engine/career`, not pushed)

| Commit | What |
|---|---|
| `2066d81` | engine: careerPack behind the AppPack contract, conformance and career tests |
| `bb9b62e` | worlds: the hiring world, harness, baselines, pack matcher and ablations |
| `572c53f` | Results (iteration 1); "never ask" copy names the SSN |
| `d6e89eb` | engine: the exposure-floor pass applies the pack's selection hook (goldens byte-identical) |
| `43d93a3` | Iteration 2: world realism v2, the new-employer limit and its variants, gates (original + replacement) |
| (iteration 3, after rebasing onto `origin/main` `70c988b`) | Official gates in code and in this document; deadline-aware pacing; stated fill-by dates; tests |
