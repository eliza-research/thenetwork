# F65–F72 corporation review

## Final independent review

C26 · F72 · high. An adult coordination record was accepted at age 25. A later record from the same simulated person carried a minor signal. Ingestion correctly declined the second record. The original record still contributed to training reads and a synthetic release that spent 0.10. The age authority now said the person was ineligible. See `member-flywheel-before.log`. Require a current adult owner for each active record and repeat the check after key lookup. A 25-person batch that loses an eligible person must spend nothing and write no release receipt.

C27 · F72 · high. The erasure bridge and the staff game resolved a member ID as a key ID. A key named after someone else could be destroyed on that person's erasure request. The same problem affects an unchecked extra ID from a resolver. A registered key that has never held a span also needs erasure. Check the registered owner of all keys, including held records, before shredding. Reject a staff request whose member and key identify different people.

The engine now reads current adult eligibility without altering the age record. It repeats that check after key lookup. The generated release guard sees only eligible records in the selected batch. Records under a hold remain encrypted until erasure. The bridge finds all registered keys of the requested owner, including unused keys. The audited game endpoint validates each supplied identifier. Supplying a malformed member ID alongside a valid key previously deleted the key with HTTP 200. It now returns 400. Conflicting owner and key IDs return 404. An age hold does not block an authorized erasure. Staff roles, audit and the game-only restriction still apply.

The same two-span replay now has zero active contributors, no export and zero spend. The previous values were one contributor, one export and 0.10 spent. The multi-day fixture restores the age records, holds one person from a 25-member batch, and verifies that no new receipt or spend appears. The held owner's two records can still be erased. The tests also cover an age change during key access, key collisions and a real local Postgres key tombstone after account deletion. The game does not persist a reloadable set of raw spans. The restoration check covers the authority, and the Postgres check covers the durable keys.

Four regression cases failed initially. The separate malformed-identity case also failed. After the fixes all 21 selected checks passed. See `runs/network-review/checks/member-flywheel-{before,red,target-red,after,green}.log`. The tests used fixed simulated inputs and loopback HTTP, with no model calls or external sends.

```sh
NETWORK_CHANNEL='' REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --hookTimeout=600000 packages/corporation/test/corporation.test.ts apps/observatory/test/corporation-api.test.ts packages/corporation/test/corporation.pg.test.ts -t 'F72|parameterized 3-day|flywheel/shred executes|real mode|role|auth|staff|erasure|tombstone|shred|GDPR'
```

Review base `93ffccd09`. The corporation runs as a simulation in the prototype and the Observatory. No real transfers, outreach, deployments, or data exports were authorized. The eight `spec/corp*.md` files own state transitions. Services bind those transitions to people, offers, proofs and keys. These bindings need separate tests. The simulation cannot establish compliance or production readiness.

## First pass

Each row gives the initial behavior, the source at the review base, and the required result. The browser walkthrough uses synthetic data.

| ID | Impact and reproduction | Acceptance |
|---|---|---|
| C01 · F65 · high | Click Cast twice in the same ballot. The count goes from 1,428 to 1,430 at `prototype/corporation.html:2826`. An active offering also accrues cooldown days at lines 2834–2864. | Count one vote per proposal. Close an offering before any cooldown starts. |
| C02 · F66 · high | Send a new proposal on a funded deal. Check the last proof and release $12,500 without acceptance. Lines 2941–3009 permit immediate release, repeat payment and new counter-offers on settled terms. Switching cohorts preserves old checks. Negative inputs become positive amounts. | New terms start in draft. Fund only a valid proposal. Confirm disclosure and attendance after activation. Release the agreed amount once. |
| C03 · F67 · high | Select Minor. The old adult offer and all three feedback actions remain. Report an offer as misleading and request bouldering again. The same quarantined merchant delivers again at lines 1714–1721 and 3029–3118. | Scope history and actions to the simulated person. Admit a commercial candidate only when its own utility clears 78. Block quarantined merchants at delivery and show no offer for minors or holdouts. |
| C04 · F68 · high | Run JOB-441, reset and run again. Credits rise from $148.50 to $150.20. A failed proof reports quarantine but still pays on Enter at lines 3123–3188. | Reset both credits and the queue together. Refuse rejected or paid work on both input paths. |
| C05 · F69 · high | Set D30 and pay twice before submitting any proof. The displayed total becomes $380 from $140. Lines 3194–3266 accept arbitrary nonces and share days across missions. | Verify the selected proof, advance its retention clock only, permit one payout, enforce the lifetime cap, and offer revocation before release. |
| C06 · F70 · high | Accept the sponsor call. Switch to investor mode. Recording stays on at 00:14. Reset also clears suppression, and charges clamp at the limit while tools continue at lines 3280–3388 and 3553–3559. | Keep consent and transcripts local to a single call. Preserve opt-out and refuse over-budget operations. |
| C07 · F71 · high | Run all gates. Choose another path. Sign-off becomes available using the previous run. Rollback leaves the old gates usable at lines 3406–3477. | Bind gate results to one candidate. After rollback require a fresh run before another rollout. |
| C08 · F72 · high | Shred all three keys and export. Lines 3490–3534 still spend epsilon. The budget reset can also bypass the cumulative limit. | Only export when active records remain and the budget permits it. Do not replenish epsilon within the same run. |
| C09 · F65, F67–72 · high | In `packages/corporation/src`, age checks spread caller evidence after the actual identity and age. An older nested reading replaces a younger one. | Bind the person to the operation and preserve both readings. Refuse identity mismatch. |
| C10 · F67 · high | `demand-exchange.ts:272,395–419,505–512,571–580` redraws a member's bucket and can apply a foreign or missing offer to another merchant. | Preserve membership across offers. Match the merchant and recipient. Do not bill or settle when lookup fails. |
| C11 · F69 · high | `missions.ts:469–552` uses the promoter's latest state even when an earlier proof ID is supplied. A paid proof can vest, revoke or collect against the next proof. | Apply each transition only to the requested proof. Preserve prior payments and lifetime totals. |
| C12 · F70 · high | `video-outreach.ts:149–156,493–509` adds suppression after stopping only the selected session. Parallel scheduled and connected calls for the same contact continue. | Stop all active calls to that contact, including pending calls. Leave unrelated calls alone. |
| C13 · F72 · high | `model-flywheel.ts:192–235,321–392,490–554` accepts reused keys and ignores the export selection when counting eligible records. This breaks independent erasure. | Protect key ownership, revoke only that person's records, enforce selected keys and refuse empty batches without spending epsilon. |
| C14 · F66–71 · high | Entity maps use unconditional writes for caller IDs. A second job can replace paid work under the original ID. | Reject re-use before mutating an existing record. Keep the original lifecycle and ledger. |
| C15 · F65, F66, F72 · medium | Four range controls re-render on every input event, detaching the focused control and interrupting keyboard adjustment. | Keep focus while changing consecutive values. |

The chosen UI repair keeps the existing tabs. They show the current transition and disable unavailable actions. Separate wizard pages would duplicate the state. Toast-only rejections would leave invalid actions available. The service repair keeps identity checks in the owner of each map. A UI-only fix would leave the service path open. Duplicating identity maps in the generated per-item models would add a second source of truth.

## Repair and repeat review

All 15 findings have changes and regression checks. C14 applies to caller-supplied IDs for jobs, deals, offers, proof submissions, calls and proposals. The services keep the original record and reject a second write. The browser tests now cite all 14 story headings. I kept the simulation separate from the production rule generator. The integration tests call the service classes that consume generated rules.

- Before the change the new checks had six failures. After the change the same walkthrough showed one vote, no unpaid proof release, no prior offer or feedback for a minor, no overpayment, no recording from the old call, no stale gate approval and no export after the last key was removed. Browser logs, screenshots and recordings are under `runs/network-review/{before,after}/corp/`.
- A second review caught a narrow-screen overflow on the full cash value. The summary now uses millions and the ledger shows the precise amount. It also caught a routing count for an ineligible merchant. The final rerun exercised two consecutive keyboard changes, quarantine, proof rejection, revocation and erasure. `REQUIRE_BROWSER_AGENTS=1 pnpm exec vitest run tests/qa/corporation-prototype.qa.test.ts` passed all three tests on Chromium. The walkthrough recorded no page errors.
- `REQUIRE_PG=1 pnpm exec vitest run packages/corporation/test/ apps/observatory/test/corporation-api.test.ts tests/e2e/corporation-full-stack.e2e.test.ts packages/sim/test/corp-sim.test.ts` passed 44 of 46 checks on the first run. The 10,500-step fuzz run exceeded 30 seconds. The 90-day replay exceeded the 150 ms gate. A single-worker retry measured 221.52 ms while the host load average exceeded 100. No thresholds were changed. These measurements cannot establish a speed change.
- These are hand-written scenario tests using seeded simulation and synthetic browser data. No provider or model was called. The tests do not establish live readiness.

## Independent limits review

C16 · F65 · high. The treasury pays the same caller-supplied payout ID twice, if there is cash. The assembly index checks voters by proposal but accepts one vote receipt ID for two voters. Reject the second ID before any account mutation. Keep each successful receipt in the index even if a caller later changes the copy it received. Keep the vote key unambiguous when either key includes a separator.

C17 · F65 · high. `treasury.ts:679` accepts the caller's elapsed days instead of the time since the offering closed. An immediate request with 30 days resets the lock. Read elapsed time only from the injected clock. Model replay can advance its own simulated clock to the trace time. A direct service caller cannot accelerate the lock.

C18 · F65 · medium. `meterCashflow` truncates fractional cents, admits infinity and can produce a number outside the safe integer range. The source model uses integers. Reject invalid money and counts at the engine boundary, including accumulation that exceeds safe integer limits. The original treasury and ledger must stay unchanged.

## Cross-check against the independent whole-codebase findings

The separate audit used revision `07888b93a`. These checks use the current checkout.

C19 · N1, X7 · high. Observatory seeds a corporation even in real mode. Its command routes execute synthetic payments, outcomes and reviews. Keep the Seed, Day, Vote, Erase and Sign-off simulator inside game mode. In real mode there is no approved live corporation adapter. Return an explicit unavailable result without a seeded overview or write. Do not use the simulation's nine HTTP twins as production evidence.

C20 · X4 · high. The public API extends AccountHooks but drops onPersonErased in `platform/src/api.ts`. The existing PostgreSQL bridge test passes the hook directly to Accounts. Test the public delete-all route on both stores and require the same person identifier exactly once.

C21 · N2–4, N6–9, X1–3, X5–6 · high. The day engine is a scenario runner. It accepts simulated gate results, retention days, head counts, work, votes and recording decisions. It reports spending before the treasury accepts it. Replaying the same day can credit it twice. Generated repository IDs restart at one and both demand branches use ntwrk regardless of app. Require stable posting keys, correct app and running balance, one report per day key and refusal of unfunded work. An in-memory export must not claim a remote encrypted result. Preserve deferred live scope.

C22 · N13 · high. The E2E approve fixture uses the founder's identifier with a different person's age evidence. Use age evidence belonging to the signer on the success path. Keep a separate rejection check for mismatch.

C23 · F72 · high. A day with one approved record uses `Math.max(25, includedRecordCount)` in the persisted export. A repeated member can occupy many rows. The external schema requires at least 25. Count distinct active contributors before spending the day’s budget or inserting an export. Test 25 rows from 24 owners and then a 25th owner.

C24 · N5, X6 · high. A shared day silently records every demand offer under ntwrk. The SQL receipt inflates a group below 25 or supplies 30 for a missing count. An explicit application at the offer or day must agree with the other scope. Reject unsupported, missing or undersized cohorts before billing. Keep synthetic evidence explicit in each fixture.

C25 · N10 · high. An export can include a missing key alongside a valid key. Its app histogram discloses which apps contributed. Independently adding noise using the whole budget to the count, average and per-app counts exceeds the nominal budget. Reject unknown keys, limit contributions per person, use fixed app bins and split the budget across the histogram and clipped duration sum. Derive displayed count and average from the perturbed results. Keep deterministic game output isolated from live release.

## Repairs and verification of the independent audit

- C16–C18. The treasury records accepted receipt IDs, separates voter and proposal keys and checks whole safe numbers before changing any balance. It derives offering cooldowns from the clock. The direct treasury checks initially had two failures. The rerun passed 26 tests. The before and after logs are under `runs/network-review/{before,after}/corp/treasury.log`.
- C19–C22. Observatory restricts corporation game commands and overview data to game mode. The public account deletion route forwards the existing erasure callback. In both memory and PostgreSQL the callback received the same person identifier once. The first replay of these checks had three successes and one separate fallback hook timeout. That fallback case passed in isolation. See `runs/network-review/after/supply/repeat.log` and `page.log`.
- The game repository now settles a day with a unique input receipt. One lock serializes ledger writes and appends votes. Snapshots use a consistent transaction. Restoration refuses to merge a different populated state. A repeated day cannot pay or credit the ledger twice. The original day checks exposed six failed assertions. The database and game suite subsequently passed 35 tests. A staff ballot now uses the same persistence path as a day ballot. The sign-off fixture uses the actual adult signer.
- C23–C25. A negative replay exposed the 26-row, 25-owner discrepancy. The stored batch now uses 25 distinct owners. A 25-row batch from 24 people spends no budget and creates no receipt. A missing key rejects the request. The simulated aggregates select one bounded contribution per person. Half the budget covers one histogram over the full fixed list of apps. The other half covers the clipped duration sum. The total and mean come from those two noisy results. Counts on internal game receipts are private metadata. Demand fixtures now supply their own app and synthetic group count. The three allowed app paths each persisted two offers while refusing a parallel undersized group.
- The final rerun used `LIVE_TEST_EXISTING_POSTGRES_ONLY=1 REQUIRE_PG=1 pnpm exec vitest run --hookTimeout=600000 --maxWorkers=1 packages/corporation/test/{corporation,corporation.pg}.test.ts apps/observatory/test/corporation-api.test.ts tests/e2e/corporation-full-stack.e2e.test.ts`. It passed 35 of 35. See `runs/network-review/after/corp/cohort.log`. The longer setup limit isolates the PostgreSQL template queue. The tests retain their own time limits.

A process-only receipt would lose replays after a restart. A transaction for each posting could leave an incomplete day. The repository now commits the receipt and postings together. The prototype retains the original story boundaries.

## Scope and evidence limits

The game exercises the engine with synthetic outcomes. It cannot prove returned compute work, mission attendance, legal eligibility, avatar call consent, payment delivery, a production privacy guarantee or remote dataset storage. The real-mode route declines these operations. Each `simulation:` receipt identifies only a game result. N1, N6–N9, X5 and X7 still require independent production evidence before anyone can describe them as live integrations. X8 belongs to the separate emulator review. A stable game day and PostgreSQL ledger do not rehydrate every process-local simulation engine. No owner approval, live provider request, public release or real payout occurred.
