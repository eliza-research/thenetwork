# Pilot and rollout

The first pilot is slop.date in New York City. Enroll about 40–75 committed adults in a few nearby neighborhoods. A committed member completed onboarding and opted into proactive messages. An active member exchanged a message with the agent or took part in an opportunity in the last 30 days. The Network's own NYC pilot follows love. Open enrollment in friends and career does not authorize live matching or sends.

This is the build and acceptance plan for the [product spec](README.md). [Owner actions](https://github.com/eliza-research/thenetwork/issues/22), the [cutover issue](https://github.com/eliza-research/thenetwork/issues/126), and [PR evidence](../../CONTRIBUTING.md#122-evidence-checklist) carry changing evidence. Complete each gate with current evidence before promoting a release.

## Delivery order

| Step | Owner | Depends on | Acceptance |
|---|---|---|---|
| 0. Confirm owner decisions | Founder and ops | | Record operating targets. Resolve remaining owner decisions before they gate the relevant rollout. |
| 1. Qualify the backend and sites | Platform | 0 | Qualify the Railway backend (the only backend target, `deploy/backend`) and the matching signed Pages proxy pair. Preserve account and history continuity with the canonical Postgres database. Identify the deployed build. Stage before production. |
| 2. Qualify data and recovery | Platform | 1 | Apply reviewed migrations using the owning login. Run the application under a restricted login. Turn on backups and point-in-time recovery. Restore in isolation and replay erasures. |
| 3. Qualify the shared line | Platform | 1, 2 | Eliza gateway receives Blooio, calls the signed turn and sends its returned replies. Backend proactive messages go through signed Eliza delivery. Qualify provider receipts, persisted queue, retry, send fences, the one live owner and P3 delivery. |
| 4. Qualify agent-first onboarding | Platform and engine | 1, 3 | Real in-agent signup and readback use the same account and approved app. Check invite, age and preference readback with actual supported clients. Qualify matching profile fields and the Eliza conversation path. |
| 5. Qualify private photos and ratings | Platform and engine | 2, 4 | Adult and consent checks precede intake. Recheck on completion. Use private storage, active Clef rating policy and weekly ratio monitoring. P2 alone changes the placeholder weights. |
| 6. Qualify the review judge and staff the exception desk | Platform and reviewers | 1 | The review judge decides every item (owner decisions D15 to D17 of 2026-11-22). Record the live qualification (`pnpm run review-eval --live`: recall on `must_flag` rows with its 95% interval, approval rate on `may_approve` rows, adult and minor). Staff decide only held items, app-scoped and named. Check the exception deadline, the judge alerts and the daily budgets. |
| 7. Qualify probes and relay | Engine and platform | 3, 5, 6 | Text-only anonymous probes, independent yes, a short public first date, persistent post-match relay, consent per item and no appearance leak. Qualify the Clef block path and the relay audit. |
| 8. Qualify feedback, reports and bans | Platform | 7 | Check post-date feedback, an actionable report, holds and bans, consent withdrawal and age downgrade, including queued relay and photo intake. |
| 9. Qualify consent and HELP live | Platform and ops | 3 | Check STOP, STOP ALL, START, HELP and leave on a test phone. One keyword owner. No sends after STOP outside the compliance path. |
| 10. Deploy the Observatory | Platform and ops | 1, 6 | Private access, staff sign-in with second factor, app roles, app and safety dashboards, and audited read/reveal. |
| 11. Turn on monitoring | Platform and ops | 1 | External uptime and heartbeat, queue/backlog, send failures, SLA, safety and invariant alerts with owners. |
| 12. Confirm costs and audit closure | Platform, engine and ops | 4, 5, 11 | Cost ledger and daily alert cover LLMs, Workers AI and carrier costs. Close P0 and love-relevant P1 audit findings or record their approved disposition. |
| 13. Live from first deploy | Founder and ops | 1–12 | Confirm the committed adult cohort and track the precision baseline on live sends. The owner chose "Live from first deploy" on 2026-11-22: the production start command (`deploy/backend/railway.toml`) has no `--dry-run`, so with `NETWORK_CHANNEL` and its credentials configured, the queued sends of every app are real from the first deploy. There is no shadow period. |

Workstreams are the app packs and their worlds, and the platform and integrations. The pack sequence is the shared conformance core, love, local friends and career, then attention, plans and capital across apps. The cross-app platform can proceed in parallel with the love pack. Each pack runs on the shared engine with app-specific rules.

The original estimate was about 35 engineer-days plus shadow. See [historical PRD §37](source/prd.md#37-mvp-build-plan-and-milestones) for the original milestones and estimates. Railway is the only backend target. Each Pages project forwards to the Railway backend through its signed router. The owner decision of 2026-11-22 (D19) removed the Cloudflare container backend that [PR #132](https://github.com/eliza-research/thenetwork/pull/132) proposed. The deployment itself still needs public signed API and real-client evidence. Keep one active send owner.

## Prototypes

| ID | Exercise | Decision or acceptance |
|---|---|---|
| P1 | Concierge pilot with 20–30 NYC adults, human-composed probes and shadow engine | ≥25% mutual yes, ≥60% of booked dates happen, ≥20% want a second date. Actual sends require approval. |
| P2 | Fit Clef on consented and labeled adult photos. Plan for about 4,000 labels from six or more raters on 600–1,000 photos. | Held-out AUC improves over placeholder and group and rating-quintile ratios are ≥0.85x. Use the [P2 decision rule](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/docs/results/2026-10-09-clef-fitting.md) for fitting and promotion. |
| P3 | Qualify Blooio on 10–20 test phones for three days | Measure throughput, new-conversation cap, receipts and attachments. Require delivery margin and no account flag. |
| P4 | Compare rules-only onboarding with rules plus the LLM reader on controlled and consenting journeys | ≥80% hard fields complete in 24 hours, ≤12 turns and zero wrong gender or seeking values. Check readback and ambiguous text. |
| P5 | Photo in probe | Closed by founder on October 11. Probes are text only and members cannot view each other's profile. Code and simulations use the no-photo arm. |
| P6 | Curate 50–100 public NYC first-date venues | ≥80% rated good. Decide which booking links or partner reservation options are appropriate. |
| P7 | Hand-run relay in P1 | Persistent post-match thread. Optional number exchange and voluntary per-item photo share. Qualify wire support before offering an unsupported item. |
| P8 | Evaluate indicators of unreliable age attestations without ID | Measure with consented or fictional journeys. Fix the required safety gate before live sends. A phone-based ban remains binding. |

## Evidence before live Love sends

- All blocking simulation gates pass on pinned seeds. Require zero private or cross-app leaks, invariant violations, underage multi-person contacts that break `teenFriendAgeRule`, `teen_*` gate counts and stated filter violations. Run real Postgres integration including security, and full HTTP end-to-end journeys. A skip in a required Postgres gate does not count as evidence. Report that the simulation uses a deterministic stand-in review judge. Qualify the live judge separately.
- The love age-liar contact, adversary contact and harm-event reductions each target at least 90%. Fix those safety cuts before live sends. The founder's earlier waivers cover dates per member-month, smallest-group ratio, second dates, reveal back-outs and probe text length. Each still gets weekly review. The waivers were for a shadow period; the owner decision of 2026-11-22 (D13, "Live from first deploy") removed the shadow period, so whether they also hold for live sends is an open owner question.
- Exercise the signed inbound and persisted outbound pipeline with a simulated Clock, real throwaway Postgres, controlled personas and a provider substitute. Include review, keyword join, probe and booking, duplicate turns, outage, restart, STOP, leave, age changes and queue expiry. Require zero lost or duplicate messages, zero ordinary sends after STOP, zero minor contacts that break `teenFriendAgeRule` (every minor contact while teen introductions are stopped, `teenStop`), expected app routing and terminal queue outcomes.
- Qualify the real agent and the real provider separately. Record agent client, version, model, provider, supported consent surface, observed result and evidence. Run scripted and real-model journeys for ambiguous consent, profile readback, member privacy, scam handling, application routing and age safety. Use fictional or consenting members. Review the app path before enabling any new send or matching switch.
- Measure P3 and confirm STOP, HELP and report on the test line. Staff and rehearse safety on-call. Require urgent response within 1 hour and others within 24 hours. Confirm the Observatory audit and two-click member evidence. Verify one backup restore and cost alerts.
- Retain the precision baseline by category from the first live sends. The proposed baseline targets 80% judge approvals that staff do not stop, 40% recipient opt-in and 70% worthwhile interruption. Confirm the founder-approved baseline and staff the SLA.
- Reach at least 40 committed NYC adults. The owner approved live sends for every app and chose "Live from first deploy" on 2026-11-22: a production backend with the send channel configured sends real texts from its first deploy. Only an authorized operator switches matching on and records the change.

For per-pack validation, see [PRD §40.8](source/prd.md#408-simulation-and-testing-per-app), the [simulator guide](../../packages/sim/README.md) and [validation rules](../../CONTRIBUTING.md#6-the-validation-layer). love uses pinned seeds 13–16 over four weeks with private ratings on and text-only probes. The love scammer median reach target is at most one. Friendship measures repeat groups, friendship improvement over one-off dinners, zero travel/affinity/age violations and V14 ≥85%. Career checks ≥0.8 outcome ratio at each automated stage, zero protected/proxy judge mentions, zero jobs missing pay range or unverified employers reaching candidates, and refusal of all discriminatory requests. The shared conformance suite covers age, consent order, blocks and holds, privacy canaries, budget and quiet hours, judge veto, deterministic replay and mutual geo. Product test and formal obligations are distinct from recorded release evidence.

## Weekly Love pilot scorecard

| Measure | Gate | Pause or roll back |
|---|---|---|
| Mutual yes per probe | ≥25% | Under 15% for 2 weeks |
| Dates held per mutual yes | ≥60% | |
| Second-date rate | ≥20% | |
| Median time to first date | ≤14 days | |
| Worthwhile interruptions | ≥70% | Under 50% |
| Mute, STOP or complaint rate | Under 5% | Over 10% |
| Minor contacts | 0 | Any |
| Safety reports per 1,000 dates | Track and answer urgent reports in 1 hour | Any harm to a minor or rating/contact leak |
| Outcome ratio by rating quintile and group | ≥0.85x | Under 0.8x |
| Probes received by top 10% of members | ≤20% | |
| Items held for staff, and held items that expire unsent | Track | Judge cannot run on more than 10 items in 24 hours |
| Cost per active member-month | Owner-set target | Over budget |
| Blooio delivery failures | Under 2% | Any carrier account flag |

Track V14 at ≥85% in simulation and ≥70% in the pilot. For the wider Network MVP, measure opt-in ≥40% of sent proposals, completion ≥70% of mutually accepted opportunities, ≥20% of positive first meetings leading to another interaction within 60 days, first meaningful outcome within 14 days for ≥60% of members, and ≥30% of members vouching for someone with invitee activation comparable to seed activation. Track reach and opportunity distribution by group, newcomer and neighborhood. Record denominators and uncertainty. Use the [PRD experiment matrix](source/prd.md#appendix-c-validation-experiment-matrix) for comparisons.

## Owner decisions and follow-up

- Track whether same-face ban evasion detection is in scope before pilot. Phone and person bans apply today.
- The configured line limits remain 20 new chats and 200 agent-started messages per day until P3. The daily cost alert is $50 across all apps. Owners still set cost per active member, monthly budget, unit prices, recovery objectives and on-call roster.
- The Clef ratings default is on. Use placeholder weights until P2 qualifies a fitted file with provenance. Use the production Clef relay classifier before live relay; production refuses to start without it, and a classifier that cannot run blocks the text (owner decision 2026-11-22, D18). Keep peer visibility restricted to consented relay.
- Teen friendship introductions on friends.help and in the ntwrk `Friend` lane are on from the start; staff keep one stop (`teenStop`) for every app that offers them (owner decision 2026-11-22, answers A2 to A5; [founder decision history](source/founder-decisions.md)). The owner accepted the residual risk: the typed birth date is the only age evidence, so an adult who types a teen birth date and keeps it consistent can reach minors after a model approval only (L1). Report to the owner: upstream Eliza must know about teen friendship items and relay on friends.help and ntwrk.party (L3), the legal review (COPPA, New York Child Data Protection Act, assistant app rules; L4), and the simulation's `h_teen` poser counts with 95% confidence intervals (L5).
- Automated review (owner decisions D15 to D17 of 2026-11-22: "always on, but we want to remove human review, it should be fully automated", "Everything automated", "Hold for staff"). The owner accepted these risks: (1) a model approves contact between strangers, and no person reads an approved introduction before the first probe; (2) a model approves contact with and between minors (13 to 17), and the only age evidence is a typed birth date, so a consistent adult who types a teen birth date can reach minors after a model approval only; (3) a model can miss what a person would catch (a pickup line on a friends app, a work pitch to a teen, a scam), and code gates do not read meaning: a code check holds obvious injection text, a subtle one can pass; (4) an outage, a budget stop or a parse failure moves items to staff, and unhandled they expire unsent; (5) member facts that staff saw (first names, ages, reasons, texts, place and time) go to the model provider (Surplus, OpenAI fallback). Open for the owner: gathering authoring, invitation review and grouping stay staff steps; home-entry help stays a safety case.
- friends.help and peon.biz are live with the other apps from the first deploy (owner decision 2026-11-22, "Live from first deploy"). Qualify their own worlds and production entry with the same evidence as love. New York City's broader Network pilot follows love. Any new live city follows the [expansion gates](source/prd.md#256-expansion-gates).
- Follow the existing support and operator routes for unanswered questions about retention, security key rotation, recycled numbers, legal requirements, role scope and separate lines. See the [historical gap analysis](https://github.com/eliza-research/thenetwork/blob/ce1d66ed10e10aef31ddcea2d1fe2c963f51b9b0/docs/mvp-gaps.md#5-open-platform-questions) for original questions and [owner tracker](https://github.com/eliza-research/thenetwork/issues/22) for current dispositions.
