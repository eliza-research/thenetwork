# Independent review of member and staff changes

I revisited the revised member and staff paths after the original fixes. These checks use synthetic contacts. The browser runs on loopback or local files. No message, identity, grant or suppression leaves the machine.

| ID | Finding and evidence | Acceptance |
|---|---|---|
| CR1 · high | The marketing prototype appends a suppression row for each request. The Unsuppress action removes every row with that hash. Add a permanent minor block and then an adult STOP with the same address in different case. Unsuppress the new row. The permanent count fell from two to one. The PostgreSQL and memory stores already keep the stronger restriction. | A repeat must not create a reversible copy of a permanent block. A new minor flag upgrades an existing block. All three sources of suppression must use the same rule. |
| CR2 · high | In `prototype/join.html` the lanes sign-in branch opens the previous visitor's age for a new number. Refuse a verified child at join and sign in to lanes with that phone. The browser exposed Business, Friendship and Dating. | An unknown or refused number sees No account found. A successful teen signup can reopen the saved friendship choice. The refused identity cannot open a second user's lane editor. |

The cross-page authorization example in Studio has an opaque origin. It can select fixed teen and adult scenarios. Custom member choices do not travel through its address. The single-page flow and production site use their saved selections.

The Chromium 158 run reproduced both problems in the same session. With the fixes, the permanent count stays at two, and the refused number sees no lanes. The four matching browser QA cases passed with `REQUIRE_BROWSER_AGENTS=1 pnpm exec vitest run --project qa tests/qa/prototypes.qa.test.ts -t 'prototype/(auth|join|marketing|observatory)'`. The before and after screenshots, recordings and JSON logs are under `runs/network-review/{before,after}/cross/`.

## External publication handoff

CR3 · high. The signed review route can return a hold with a packet hash. The console discards the hash on a 403, treats the 200 gate denial as success, and has no action to publish an approved draft. Reject also appears for completed and active events. A reviewer without the analyst grant cannot open the only drawer that contains this control. The prototype lists events with no action at all.

An authorized reviewer must see the draft text and venue before deciding. A held decision must require a distinct action, carry only the current packet and expire on an identity or draft change. A successful approval should permit an explicit publish step. A pending provider receipt cannot produce a success message. An active listing is read-only. Keep configuration and administrative controls closed to a reviewer who lacks those roles.

## Combined lane changes

CR4 · high. `POST /api/me/domains` counts submitted chips before writing lanes. The network layer also counts private and explicit tags, which can exhaust the remaining slots. The latter check runs after the server has applied domain and work-mode changes. A tag-limit error can leave business matching enabled despite reporting a failed save. A rejected mixed request must preserve the previously enabled domains, adult work modes, exchange opt-in and public tags. Verify with a browser session backed by real memberships and private tags.

## Root integration review

CR5 · high. The engine judge computes a UTC day before waiting for its app's budget lock. The review judge compares its clock with the lock date before admission. The engine lacks the second check. A blocked admission at midnight could use yesterday's allowance for today's attempted request. Reproduce with the existing UTC rollover lock fixture. The admission must use the current allowance or defer. The root reviewer owns the fix.

CR6 · high. The delivery rule requires a current eligible adult. The delivery hook reads the review and participant status. A separate lookup checks the age and open minor signal only. A provider receipt from before a staff hold can arrive during that hold and trigger the marketing webhook. In the existing local listener case, delay one accepted invitation until a staff hold, then release the hold and accept a new one. Only the latter may arrive. Keep the existing opaque keys and payload limits.

CR7 · high. Equal-time evidence can give a member a different history from the capital balance used for matching. The sample joins an adult at 100, accepts a plan at 110, records confirmed attendance at 130, applies a delayed age restriction at 130 and restores adult eligibility at 140. The runtime used insertion order and awarded two units. History followed `contributionHistory.md` and applied the age restriction first. It omitted the attendance and awarded zero. The same evidence and a restart must give the same result on both surfaces. The reproduction uses the actual TypeScript ledger and generated priority rule in `runs/network-review/capital-tie.mjs`. The root reviewer owns this change.

## Verification and limits

- CR3. The initial Chromium recording shows a bare HTTP 403 and an invalid Reject action for a live event. The repaired console shows the text, venue and publication channel. An explicit action confirms a hold. A separate action requests publication. A stale approval or rejection fails under the database lock. A pending provider receipt produces an error, and an active listing has no actions. The first visual pass caught a stray closing tag. The first role-switch test found the safety panel blocked reviewers before it could render the event list. The repaired role only sees city operations authorized by that grant. The Chromium retest and signed stale-decision case passed. The React case covers a simulated 403 followed by approval and a pending receipt. The PostgreSQL case checks the real HTTP route with the deterministic judge. No event was published externally. Runs use `pnpm exec vitest run --maxWorkers=1` with `apps/observatory/test/observatory-redesign.test.tsx -t 'Real Mode Review Judged'` and `packages/network/test/meetup-external-matchmaking.integration.test.ts -t 'staff publish retries'`. The latter sets `REQUIRE_PG=1`. The browser capture ran with `node --import tsx runs/network-review/event-review.mjs` and the before or after argument.
- CR4. The initial 400 response enabled Business and turned on jobsOffering. The service now checks remaining capacity before combined domain changes and again under the tag write lock. Work modes follow a successful tag write. The domain and tag stores still use separate transactions. A concurrent change that consumes the remaining tag slots after the first check can leave a domain change applied. The error includes the current domain state so the browser can show it. The first combined rerun hit its 60-second test timeout. The mixed-save probe now has a separate signed session and the same tag count and request.
- Review requests count claims. A claim retry uses a new slot. Provider retries during the same claim can create additional HTTP attempts. Engine requests use a separate attempt counter. The qualification report gates a claim of successful evaluation for a provider, model and prompt. It grants no permission to contact a member.

- CR4 verification. The original signed test of a save after STOP passed. A second run of the mixed and exchange cases hit a 120-second setup timeout. Both signed cases then passed against a clean PostgreSQL database when run directly with the same assertions and no Vitest timeout. See `runs/network-review/after/cross/tag-manual2.log`. This check does not establish a pass under the normal runner.
- CR6 verification. A local listener collected two lifecycle notices before the repair. After it, only the eligible recipient generated a notice. The delayed receipt under an active hold generated none. `REQUIRE_PG=1 pnpm exec vitest run --hookTimeout=600000 --maxWorkers=1 packages/network/test/service-platform.test.ts -t 'signup and a received invitation'` passed one case. See `runs/network-review/{before,after}/cross/lifecycle.log`. CR5 and CR7 were handed to the root reviewer for implementation and validation.

### Follow-up on failed age checks

CR8 · high. `packages/network/service/service.ts` writes the confirmed staff result as a private age facet. The later booking check in `teen-roster.ts` skipped this result. Two signed staff changes after booking each allowed the simulated provider one attempted delivery. One failed check was on the 17-year-old peer. The other was on the 18-year-old recipient. See `runs/network-review/before/age/booking.log`. Require zero attempts after either failure, on Friends and the ntwrk Friend lane. Check delayed handoff, relay and snapshot evidence. A missing or pending check alone must keep an otherwise ready pair eligible. A separate pending result, liveness pass or unrelated app pass cannot clear an existing failure. A pass for the specific failed check may restore eligibility if the remaining guards pass.

The owner then required an affirmative age check for **every** participant. This replaces the earlier CR8 acceptance test for an otherwise eligible member with no check. A current pass must belong to the member on this app and come from staff. A pass on a different app never qualifies a seat. Keep the cross-app failure exclusion. Cover hosts, alternate seats and the 18-year-old partner.

CR9 · high. The generated `peerContactTypes` in `spec/outboundAdmission.md` omitted `venue_pivot`. A venue change carries a meeting place. Two delayed change notices reached the simulated provider. One had a valid roster. The other had a peer with a failed age check. Require the first to send and the second to stay unsent. See `runs/network-review/before/age/venue.log`.

CR10 · high. The signed calendar route gave a 16-year-old a real local calendar download grant for a marked booking. The separate link in a reveal also lacked an age check. The recorded Q5 answer in `spec/product/source/founder-decisions.md` excludes teen calendar invitations and `spec/calendarInvite.md` requires a current adult. A teen booking must not issue a grant or add a link to the reveal. Recheck the booking and adult status on each later fetch. Adult meetings in San Francisco must still select the intended local time and download without a guest list. See `runs/network-review/before/age/calendar.log`.

### Source and scope of the age evidence

The signed staff route writes one canonical app-specific check under `<member>:verify:age`. A safety reviewer or administrator can record a pass or a failure. The service records the request and the result. A liveness check has a different key. The staff route accepts neither pending nor an unqualified age suggestion as a replacement. The delivery check shares the person lock with the verification writer. Once an external request has left that boundary a subsequent decision cannot withdraw it.

Migration `0140_teen_age_check_failures.sql` adds two booleans to the service's matching-age view and the two app-scoped teen projections. The pass requires the current canonical staff record on the target app. It must be confirmed and vouched for. Its validity interval contains the service Clock time. A failure on a linked person can exclude a seat on the other app. Resolving a different check cannot clear that failure. The projected failure contains no contact, note, identifier of the other member, app name or birthday. A pre-platform member without a person link still has a local failure flag. The service reads both flags for the snapshot, queued messages, inbox and relay. A cached snapshot expires at the first millisecond after an inclusive validity end.

I considered an age-pass column on the person and separate age status on each saved introduction. A shared pass would grant access to another app. A saved copy would survive a staff reversal. Reading the current verification from the existing authority avoids both errors. The historical evidence predates this flag. A current pass alone cannot establish that a past delivery had a pass.

The PostgreSQL clock and role cases passed twice with `REQUIRE_PG=1 pnpm exec vitest run --maxWorkers=1 apps/observatory/test/migrations.test.ts -t 'failed staff age check|matching age views'`. Only the second run tested the mandatory age pass. It checked the local scope, privacy of the source, another app's pass, untrusted chat tags, an expired pass and the earlier clock when the pass was valid. See `runs/network-review/after/age/pass-migration.log`. The marketing browser retest passed after replacing an unavailable Playwright helper with a conditional click.

CR11 · high. Ordinary app leave removed the failed check with the app profile. A person with a pass on a second app could regain access to teen introductions without resolving the failure. The failure must follow the same account after a number change and rejoin. Leaving an app must remove a positive pass. A new staff pass can only resolve the same app's failure. Full account erasure must remove the restriction. Retain only a person and app pair on ordinary leave. Do not retain the old member, phone, age, date, note or verification record.

CR12 · high. A booking update disappeared while the peer still had a current pass. The inbox read used the database's wall clock for the pass and the application Clock for eligibility. The two could also disagree in the other direction after expiry. Use the application Clock for both. Verify that a valid update reaches the recipient while the pass is current and a later update for that same booking is withheld after expiry. See `runs/network-review/before/age/inbox.log`.

### Second age review and results

The phone-change and leave case now passes. The old service returned `true` for eligibility immediately after leave in `runs/network-review/before/age/leave.log`. The repaired service returned `false` after leave, after a phone change, after a new pass on the other app and after rejoining. A pass on the app that had failed the check restored eligibility. Leaving that app again removed the positive pass. Full erasure removed the restriction. An old member ID cannot clear a restriction after a new member joins. These writes share the lock on the person. The test used real PostgreSQL with a fake phone-code provider and local message delivery.

Migration 0140 stores the person and app IDs in `platform.age_check_carryovers`. Ordinary leave copies a restriction in the transaction that removes the app profile. A full erasure clears the restriction after it marks the person record deleted. The first restricted-role test found that `network_service` inherits the `platform_service` role. A broad permission for erasure would have let another app delete the restriction. The second test passed with erasure limited to deleted person records. The security checks also require forced row-level security, a private origin and no extra facts in the two other apps' console views.

I used `REQUIRE_PG=1 pnpm exec vitest run --maxWorkers=1 packages/network/test/service-safety.test.ts -t 'teen age pass expired in queue|teen has no age pass|an unresolved age failure follows'`. All three cases passed in `runs/network-review/after/age/inbox.log`. A missing pass stops the first enqueue. A pass that expires in the queue stops dispatch. An update is visible before expiry and absent afterwards. The earlier combined run in `after/age/required.log` also passed the allow case with a 17- and an 18-year-old, a failed age check on either member, a linked failure across apps, two backup venue cases, a review rollback and the calendar case. The combined run had a stale assertion expecting an extra queue retry, a Clock failure at the exact end of validity and a signed concierge timeout.

The signed solo concierge case exceeded the 60-second Vitest limit on this host. I ran its same signed HTTP requests with the same inputs and assertions against an isolated local database using `LIVE_TEST_DROP_SIGNED_FIXTURE_DB=1 node --import tsx runs/network-review/cross-solo-run.ts`. The isolated run reported success in `after/age/signed-manual.log`. It used strict assertions for both age-floor checks. It ran without the Vitest time limit. I made no change to the checked-in test limit. A separate Observatory browser run passed in `after/cross/observatory-recheck.log` after replacing three unsupported locator calls.

I repeated the birthday case alone and again with its two companion cases in `after/age/clock.log` and `after/age/clock2.log`. Both runs passed with an additional check that the database had updated the expected member. The roster and the relay both accepted a valid pass at its inclusive end and refused one millisecond later. The earlier failure did not recur.

CR13 · high. An interrupted account erasure can commit the removal of one app profile and fail before it removes the second. Removing a failed check during that first step could temporarily expose a previously excluded account to teen introductions. A failure must remain in effect until the last transaction erases the account. Test the window by interrupting the hook immediately after the first profile removal. Check the other membership before a retry. Verify that a completed retry removes the restriction.

The test in `before/age/interrupted.log` demonstrated that gap. The linked account became eligible after one membership was stripped. The fix uses the deleted records in the same statement as the profile cleanup to retain the minimal restriction for a linked, live person of joining age. A failed request leaves the other membership blocked. A completed erasure removes the restriction. An under-13 refusal adds no restriction. Its cleanup also removes a restriction from a past membership. The existing phone age floor remains. Both interruption tests passed in `after/age/interrupted.log` with `REQUIRE_PG=1 pnpm exec vitest run --maxWorkers=1 packages/network/test/service-safety.test.ts packages/network/test/service-apps.test.ts -t 'an unresolved age failure follows|a signed age correction from 15 to 12'`.

The migration and role checks in `after/age/db-final.log` passed all 26 assertions in `packages/platform/test/db.test.ts` and `apps/observatory/test/migrations.test.ts`. The first run still failed in teardown. PostgreSQL waited for repeated checkpoints during serial removal of the six independent fixture databases and exceeded the hook's 120-second limit. I let the independent cleanup calls run in parallel and removed the four outstanding local test databases. On the second run teardown completed. The platform suite passed 16 of 17 tests. The simultaneous migrations in the legacy rename test reached a separate 60-second wait on the development role lock in `packages/db/migrate.ts`. See `after/age/db-parallel.log`. Neither timeout was increased. The current age schema and grants checks passed in both runs.

### Third age review and staff recording

CR14 · high. A correctly approved meeting never reached the first member. Signed requests on Friends and ntwrk produced a scheduling item in `parked_leak_review` with zero provider attempts and `thread:forbidden:57e07e54`. See `runs/network-review/checks/teen-probe.log`. The new staff result puts “age check passed” in the private facts. The public explanation of the requirement repeated enough of that phrase to trigger the guard when it scanned the whole thread. The equivalent failure label also triggered it. In the connector, putting “age” and “automatic check” in different sentences still triggered the guard. The signed service supplies other members’ private facts through `mcpLeakContext`. This can affect a person who has no failed check.

The public text now tells the member that everyone must have their age verified. It describes the automated review separately. No staff value was removed from the private facts and no guard was bypassed. The first two signed booking cases in `runs/network-review/checks/teen-green1.log` now pass on Friends and ntwrk. The local check used `node --import tsx runs/network-review/age-phrase-probe.mjs`. For each app and each synthetic private result it passed the three public welcome messages and the connector text to the real guard, alone and with the same proposed meeting time. All 16 inputs cleared both checks. The private labels themselves remained blocked. See `runs/network-review/before/age/phrase-check.log` and `runs/network-review/after/age/phrase-confirm.log`. This text check used no model, phone provider or live member data.

The signup prototype and the shared lane picker both require the pass on the app making the introduction. In the staff console a safety reviewer or administrator selects the joined person in real mode, chooses pass or failure, and confirms the name and source app. The service checks the version under the member lock before replacing the result. A stale page must reload. An unconfirmed response cannot show success. Existing authorized service callers can still omit the version under the contract in `spec/consoleMemberView.md`. The console records a staff decision. It has no document upload, automatic identity provider or new member request process.

The console shows the local result. A pass on that app cannot override an unresolved failure from a different app. The authorized staff route on the original app can record a new pass, after rejoin if necessary. This keeps the other membership private. Migration 0140 applies to current records and future removals. It cannot reconstruct a result whose only record was erased before the migration. No additional release path for a linked failure was found in the review of ordinary leave, number changes, underage cleanup, interrupted erasure and staff updates.

### Age check at delivery

CR15 · high. The queue sent a booking reminder after a teen's pass expired while the worker waited for a database lock. The new Friends case in `packages/network/test/service-safety.test.ts` locks the 17-year-old's person row at the inclusive end of the pass. It waits for PostgreSQL to confirm that the worker is blocked, advances the service clock by one millisecond and releases the lock. Before the fix, the simulated provider received one request for the 18-year-old. The queue recorded `sent`.

In `packages/blooio/src/outbound-queue.ts` the queue now sets `app.age_as_of` from the service clock after it acquires the locks and rechecks consent, just before the eligibility query. Setting it on entry misses time spent waiting. Using the database transaction time would also miss the wait and bypass the service clock. This change adds one SQL statement for deliveries that use the admission check. The existing eligibility rule and generated code are unchanged.

Run `REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/service-safety.test.ts -t 'teen age pass expire|eligible teen and 18-year-old'`. The regression failed before the fix. All three selected cases passed after it. Both expiry cases recorded `suppressed_ineligible` with zero attempts. The eligible pair still received the reminder. See `runs/network-review/{before,after}/age/claim-expiry.log`. The passing run used an isolated local PostgreSQL 16.15 on port 54523 while the shared database recovered. The test uses synthetic members, Mini seed 1, a simulated review judge and a simulated provider. It sends no live messages and makes no model requests.

### Teen contact audits

CR16 · medium. Both simulation audits counted every relay to a teen as a violation. A passed text between two eligible Friends members aged 16 and 17 produced `teen_relay_contact = 1`. The unified simulation also recorded zero unready contacts at a meeting where only one of those members had an age pass. It treated a birth date as evidence of a pass.

The full-app simulation reads the relay record for the reviewed teen opportunity. The unified simulation gets the send key from the simulated channel and checks the matching decision in the Network log. Both check the app, item, opportunity, sender, recipient, decision and text against the pair. The checks use `relayRecordMayDispatch` and `relayKindAllowed`. A message type alone cannot distinguish a text from a photo. Checking the body alone would miss a blocked or expired decision. The unified simulation also requires a pass on each persona.

Run `pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/sim/test/coldstart-and-realism.test.ts -t 'counts unsafe teen|counts a teen meeting'`. Both tests failed before the fixes and passed after them. The permitted text produced zero violations. Nine unsafe or unverified variants each produced a relay violation even alongside a valid text. With one pass missing, a relay produced both a readiness and a relay violation. The meeting produced one readiness violation. The tests use a hand-written receipt and a canned Friends world with seed 101, two initial members, a simulated judge and a 15-minute step. No model or live provider ran. See `runs/network-review/{before,after}/age/relay-audit.log`. This focused run did not exercise the full-app database query.

### Browser QA cache

CR17 · medium. A successful story receipt could survive a change to the page under test. After Vitest read two fixture pages and recorded success, changing only `prototype/join.html` selected zero tests. The first plan in `runs/network-review/checks/qa-plan8.log` marked all six HTML files and the shared script as unmapped. All 371 stories were new. That first run could not reveal a stale receipt.

The Network QA planner now adds each browser suite's served files to the inputs that Vibestack already hashes. The member and staff suite reads five pages. The corporation suite reads one. Both use the same script, stylesheet and font. Hashing only JavaScript imports misses files read by the web server. Hashing the entire prototype directory for both suites would repeat the corporation checks for a change to signup. The imported helper that supplies the server path already participates in both hashes. The separate asset parity and marketing integration tests have no story receipts.

Run `pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose scripts/vibestack-qa.test.ts`. The new case failed before the fix and passed after it. Each page change selects only its suite. Restoring the bytes selects neither. Changing the script, stylesheet, font or helper selects both. The existing check for partial, skipped and missing tests also passed. The fixture uses two local Vitest files, no model, no random seed and no live service. See `runs/network-review/checks/proto-cache-{red,green}.log`.

The repeat of `node scripts/vibestack.ts qa plan --changed --base origin/develop --json` in `runs/network-review/checks/qa-plan9.log` listed the right pages and shared files for all 68 member and staff stories and all 14 corporation stories. No prototype file remained unmapped. The plan selected 371 stories with zero uncovered. The separate browser and story suite passed 35 tests in 10 files in `qa-final3.log`. The plan measures selection. The browser run checked the pages.

### Journey references

The [inventory](inventory.md) lists eight journey modules with no direct production imports. The [conformance guide](../../../README.md) links all eight and the saved-profile journey. Each driver loads a worker that imports the corresponding generated types. The table links the driver, the worker and the test selected in `qa-plan9.log`. For the hike, the test cites the first rule on anonymous contact. The worker cites the whole story. For the other eight, each test cites its story. These references identify the checks. They do not establish a successful conformance run.

| Driver | Worker | Citing test |
|---|---|---|
| [memberRequestJourney](../../../test/drivers/memberRequestJourney.ts) | [Member request](../../../test/fixtures/memberRequestWorker.ts) | [Withdrawal](../../../packages/network/test/request-withdrawal.integration.test.ts) |
| [mutualConsentJourney](../../../test/drivers/mutualConsentJourney.ts) | [Mutual consent](../../../test/fixtures/mutualConsentWorker.ts) | [Booking](../../../packages/network/test/slop-date-path.integration.test.ts) |
| [reviewContactJourney](../../../test/drivers/reviewContactJourney.ts) | [Contact after approval](../../../test/fixtures/reviewContactWorker.ts) | [Review](../../../packages/network/test/review-core.integration.test.ts) |
| [reviewedGroupJourney](../../../test/drivers/reviewedGroupJourney.ts) | [Group hike](../../../test/fixtures/reviewedGroupWorker.ts) | [Anonymous invitation](../../../packages/network/test/plan-probe-judge.integration.test.ts) |
| [savedProfileJourney](../../../test/drivers/savedProfileJourney.ts) | [Saved profile](../../../test/fixtures/savedProfileWorker.ts) | [Platform](../../../tests/e2e/platform.e2e.test.ts) |
| [sharedLineConsentJourney](../../../test/drivers/sharedLineConsentJourney.ts) | [Shared line](../../../test/fixtures/sharedLineConsentWorker.ts) | [Platform](../../../tests/e2e/platform.e2e.test.ts) |
| [soloConciergeJourney](../../../test/drivers/soloConciergeJourney.ts) | [Solo plans](../../../test/fixtures/soloConciergeWorker.ts) | [Signed turns](../../../packages/network/test/shared-agent.integration.test.ts) |
| [travelPresenceJourney](../../../test/drivers/travelPresenceJourney.ts) | [Travel](../../../test/fixtures/travelPresenceWorker.ts) | [Signed turns](../../../packages/network/test/shared-agent.integration.test.ts) |
| [turnReceiptJourney](../../../test/drivers/turnReceiptJourney.ts) | [Delivery receipts](../../../test/fixtures/turnReceiptWorker.ts) | [Receipt replay](../../../packages/core/test/turn-receipt.test.ts) |

### External citizen sample and control responses

CR18 · medium. The quick run asked for 60 citizens. The full run asked for 120. Both drivers replaced their samples with all 160 records from the local server. The driver filled gaps with local records, marked three ordinary out-of-office replies as STOP traps and reported successful synchronization after a failed action. An HTTP 200 response with `ok: false` counted as a successful clock step with zero actions.

The driver now selects the requested number of distinct records from the server. It gives priority to the first city and keeps each of the 16 archetypes and both out-of-office cases. Taking the first 60 records would miss several archetypes. Filling gaps from local records would give the server unknown identities. The full-app run stops if it cannot get the initial sample. Its existing blocking check also requires successful synchronization and the exact count. A failed clock step or action clears the synchronization flag until a successful refresh. The existing minimums of 60 and 120 still apply. The conversion count includes previously registered members in the selected sample.

Run `pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/sim/test/external-citizens.test.ts`. Three of seven tests failed before the fix. All seven passed after it. Seed 7 selected 60 citizens and seed 3 selected 120. The tests used the real local mock server, canned replies and a local proxy for the failed step and partial refresh. No model or external provider ran. See `runs/network-review/checks/citizens-{red,green}.log`.

Run `node --import tsx scripts/sim-full.ts --quick --citizens 60.5 --response-mode invalid`. The second invalid argument prevents a simulation from starting. Before the fix, validation reached the response mode. After the fix, it rejected the fractional count. See `runs/network-review/checks/citizen-input-{red,green}.log`.

### Full-app timing before CR18

The [staff run](staff.md) and the [repeat](../2026-12-11-network-review.md) used seed 7, New York, 14 simulated days, local services and a stand-in judge. Both passed 43 blocking checks. Neither completed a teen introduction. The digest `b481759ff369b932` excludes the HTTP request and delivery counts. The runs differed by one request and one delivery. Only the first loaded a diagnostic wrapper around each fetch.

| Local log under `runs/network-review/` | Wall time | HTTP requests | Deliveries |
|---|---:|---:|---:|
| `after/staff/full-4.log` | 1,070,391 ms | 901 | 176 |
| `checks/world5.log` | 312,654 ms | 902 | 177 |

The timer starts before service startup and stops before report assembly. In the repeat, startup took 10,021 ms. The cumulative time through phase 1 was 68,939 ms. The later clock and review steps added 60,080 ms. The host had 18 CPUs. Its one-minute load average was 90.15 during the later review. This was not a measurement during either run. With two samples, different instrumentation and concurrent jobs, the timing difference cannot establish a speed improvement or isolate a database cost.

The 35-second tracking target and the 60-second test limit remain in place. Use `FULLSIM_PROFILE=1 REQUIRE_PG=1 pnpm exec vitest run --project e2e --maxWorkers=1 --reporter=verbose tests/e2e/full-app-world-sim.e2e.test.ts` to check the latter in isolation.

### Phase 0 inbox processing

The run in `runs/network-review/checks/world6.log` started after the citizen changes and before removal of a duplicate inbox check. [The simulation](../../../packages/sim/src/fullAppWorldSim.ts) called `inboxTick()` and then `tick()` at the same clock time. [The service](../../../packages/network/service/service.ts) starts each `tick()` with `inboxTick()`. The simulation now calls only `tick()` at this point. This removes one scan for pending age cleanup and one inbox drain per run. The venue closure path still checks the inbox before it advances the clock by five minutes. The sixth run cannot measure this change.

Two more runs of `FULLSIM_PROFILE=1 REQUIRE_PG=1 node --import tsx scripts/sim-full.ts --quick --seed 7 --json runs/network-review/checks/world6.json` used the same 14-day New York setup. The next run wrote `world7.json`. Both selected 60 citizens, exercised all 16 archetypes, passed 43 blocking checks and completed zero teen introductions. The second run included the inbox change. The changed ntwrk proposal count and digest preclude a claim that the runs did identical work.

| Log | Wall time | ntwrk proposals | Deliveries | Digest |
|---|---:|---:|---:|---|
| `world6.log` | 335,043 ms | 8 | 176 | `b481759ff369b932` |
| `world7.log` | 271,071 ms | 6 | 178 | `8c1692b09fe50b89` |
| `world8.log` | 333,327 ms | 8 | 181 | `b481759ff369b932` |

### Seeded full-app membership IDs

The eighth run retained the single inbox check. Its proposal count returned to eight. Runs 6, 7 and 8 each completed three ntwrk meetings, one Slop meeting, three Peon meetings and one Friends meeting. The differing delivery totals also show that a repeated digest does not establish an identical transcript.

The [account service](../../../packages/platform/src/accounts.ts) used a random UUID for each new membership. The [engine](../../../packages/engine/src/world.ts) sorts member IDs before [seeded selection](../../../packages/engine/src/policy.ts). In a separate replay, call `runEngine(input, { seed: 7 })` on `randomWorld({ seed: 7, members: 28, minors: false, aliases: false })` from `packages/engine/src/testkit.ts`. Rotate all exact member IDs, including keys and references, by 11 positions modulo 28. Keep facet IDs, history, profiles and the seed fixed. The proposal count went from 15 to 13 and back to the same 15 on restoring the original IDs. This isolates one way to change the outcome. The earlier full-app reports do not retain the exact matching inputs needed to attribute each difference.

The [full-app driver](../../../packages/sim/src/fullAppWorldSim.ts) now uses the existing twin UUID generator. The input combines the simulation seed, app, keyed phone hash and allocation number for that app and contact. Reversing other people's signup order leaves the result unchanged. An invitation keeps its ID. A new membership after removal receives a new ID. Reusing one ID per phone would tie separate memberships together. Removing proposal counts from the digest would conceal drift. The full digest and all gates remain in place.

Only the local test twin injects the generator. Both service constructors require the dev policy, `NODE_ENV=test` and `SIMULATION_MODE=1` for injection. The usual allocation still uses a random UUID. Browser requests cannot select IDs. The test uses a memory store, a local OTP fixture, seed 7 and no live model or external provider. Run `pnpm exec vitest run --project integration --maxWorkers=1 packages/sim/test/full-app-member-ids.integration.test.ts`. Three tests failed before the fix and passed after it. The expanded checks cover the network constructor and lane changes. The lane API rejected the extra ID with HTTP 400 and accepted the valid request. See `runs/network-review/checks/member-uuid-{red,green,green3}.log`.

### Early delivery receipts

Phase 0 confirmed the first person's outbound messages. On the next poll the [actor driver](../../../packages/sim/src/fullAppActorDriver.ts) sent a second signed receipt for each one with a new event ID. The [outbound queue](../../../packages/blooio/src/outbound-queue.ts) preserves the first delivery time, but the extra webhooks repeated work. Marking the entire message processed would also skip the leak check and the person's reply.

The simulation now keeps a receipt only after HTTP 200 and a stored delivery or read for the same app, member, provider message ID and chat. Unconfirmed receipts and mismatched chats still go through the signed webhook. Each first message reaches the audit and reply logic. The queue, deliberate replay tests and the digest are unchanged. The ninth run loaded the new membership IDs before this receipt change. The tenth run is the first to include both changes.

Run `pnpm exec vitest run --project integration --maxWorkers=1 packages/sim/test/full-app-actor-driver.integration.test.ts`. The seed 7 fixture uses three simulated messages and no external request. The driver previously emitted three receipt requests. After the fix it emitted two, retained all three confirmations, replied once to the welcome, and registered no extra delivery on the next poll. See `runs/network-review/checks/member-driver-{red,green}.log`.

### Lane expansion evidence

The full-app simulation reported one expansion for each successful HTTP request. A Friends member already had Friendship. An adult ntwrk member already had Friendship and work. Enabling those lanes again counted as growth. Selecting Exchange sent a request for Friendship and counted as a success even when the [member settings API](../../../packages/platform/src/api.ts) returned `exchangeEnabled: false` on the next read.

The [driver](../../../packages/sim/src/fullAppActorDriver.ts) now reads the signed-in member's lane settings before it acts. It sends `exchangeEnabled: true` for Exchange and the corresponding domain for each other lane. It counts an expansion only if the lane was off, the write returned it as on and a fresh read confirms it. An unavailable response cannot establish an expansion. The original gate still requires at least one expansion. The extra reads can change the request count. Skipping redundant writes can also change which backing memberships exist.

Rerun the actor driver test above. Two new cases failed before the fix. Both passed after it, together with the delivery case. The fixture used verified local OTP sessions for one ntwrk member and one Friends member and the actual API over a memory store. It tested duplicate requests, a new work lane and an Exchange change. See `runs/network-review/checks/member-driver-lanes-{red,green}.log`. Run 9 used the old lane counter. Run 10 is the first full-app run with all three changes.

### Reschedule a booked gathering pair

CR19 · high. Two members chose to meet again after a gathering. Each answered a new invitation. After booking and a service restart, one person corrected the original attendance record. The first booking reveal could no longer be replayed. That is the intended result. But a new request to move the meeting returned HTTP 409 and the service did not deliver the offer to the other member.

The [runtime](../../../packages/network/service/runtime.ts) treated every scheduling message as a question sent before booking. It now recognizes the existing keys for time and venue updates. It checks the exact stored message, the scheduled booking, the member's accepted seat and the approval. Both the signed response and the queue still check the current time offer. The [gathering rule](../../../spec/gatheringRepeatDelivery.md) still applies to the initial probe, any follow-up question and the first reveal. Bypassing every scheduling check would let an old question through. Requiring the original attendance choices for every later change would leave the booked pair unable to arrange a new time.

Run `REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/{monthly-gathering-followup,gathering-repeat}.integration.test.ts`. The initial run selected the judge case with `-t 'judge approval'`. It failed on the 409 and missing peer offer. After the fix all five cases passed. Both approval paths returned HTTP 200 with the new offer and delivered the peer's offer through the queue. The peer declined it. The service kept the original booking and denied replay of the time offer. Replay of the earlier booking reveal was still refused after the attendance correction.

The tests used three synthetic members in the signed HTTP fixture, local PostgreSQL on port 54527, a simulated provider, a deterministic stand-in judge and a separate held-item staff approval. The three Mini cases used two members and seed 1. No live message or model request left the machine. See `runs/network-review/checks/gathering-reschedule-{red,green}.log`.

### Match a venue change to the current booking

CR20 · high. The signed service replayed the first venue after a gathering pair had changed places twice. In an ordinary Friends booking a held notice still named the right venue but gave the wrong time. The service returned HTTP 200 on replay. The queue made one provider attempt and marked the notice accepted. The time changed after the venue update, so the notice no longer matched [the booking revision](../../../spec/meetingReschedule.md).

The [network](../../../packages/network/src/network.ts) checks the exact venue update key against the current booking revision and participant. It requires a scheduled booking, a venue, an accepted seat and current approval. The [signed service](../../../packages/network/service/service.ts) rechecks this authority on replay. The [queue](../../../packages/network/service/channel.ts) applies the same check to keyed replies and notices, including Cofounder notices after their own approval check. It keeps the existing venue name check on partner notices. Comparing only the place misses a change of time. Dropping all delayed messages would also lose current notices held during quiet hours.

The [Friends case](../../../packages/network/test/calendar-invite.integration.test.ts) used two synthetic adults. Its first version moved the stored meeting one hour and advanced its revision after a signed change of venue. The [gathering case](../../../packages/network/test/monthly-gathering-followup.integration.test.ts) used the three people from CR19 and two signed changes of venue. Both used local PostgreSQL on port 54527 and simulated delivery. Mini used seed 1. The judge was a deterministic stand-in. No live model or messaging service ran.

Run `REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/{calendar-invite,monthly-gathering-followup}.integration.test.ts -t 'a venue change cannot send|gathering attendance and private'`. The initial run selected only the judge case for the gathering. Both scenarios failed. After the change all three cases passed. Both approval paths kept the current reply and refused the old one. Friends returned HTTP 409 and suppressed the obsolete notice with zero attempts. See `runs/network-review/checks/venue-replay-{red,green2}.log`. The intervening run stopped at service construction during a concurrent edit.

The current Cofounder notice and an older notice with a prefixed acknowledgement both passed. The direct Friends notice reached the peer without revealing the sender's objection. Its first run timed out during database cleanup. A single-case retry passed at the same 120-second limit. Use the same Vitest command with `packages/network/test/{venue-swap-notice-claim,venue-swap-reminders}.integration.test.ts -t 'a Cofounder pair hears.*venue objection|a private venue objection changes the booked place and sends|a queued venue-swap notice rechecks.*prefixed current'`. See `venue-positive.log` and `venue-private.log` in the checks directory.

The final Friends test replaces the stored time edit with a signed request, a delivery receipt and two signed answers. It exposed a second problem. The new confirmation told a member to meet “at the same place” even though that member had never received the new venue. The old code looked only at messages deferred inside the network. It could not see a notice waiting in the provider queue. The service now supplies the known venue to the existing in-person confirmation. It no longer tracks a venue on deferred time changes. The test now receives Qahwah House in the confirmation. It also verifies that the superseded notice makes zero provider attempts and cannot be replayed. See `venue-time-{red,green}.log` for the single Friends case.

All 14 selected Mini cases passed after the final change. They include a restart, a declined offer, a delayed notice after quiet hours, an all-ages venue and a backup venue. Run the integration command above with `packages/network/test/{venue-swap-deferred,venue-swap-expired,booked-plan-venue-swap-sync,meeting-reschedule.integration}.test.ts -t 'deferred partner venue-swap|venue objection|venue swap|backup pivot|checkBackupPivot|swapped venue|only each participant|committed reschedule|decline and expiry'`. See `venue-reschedule-mini.log`.

### Count relay deliveries from receipts

CR21 · medium for validation. The [full-app simulation](../../../packages/sim/src/fullAppWorldSim.ts) counted one delivered relay when the service acknowledged one actor's request with HTTP 200. It still counted one when two separate messages reached the recipient. Runs 9, 10 and 11 started before the fix. Their `relaysDeliveredTotal` field measures acknowledged actor requests. Those reports cannot establish the number delivered.

The report now keeps `actorRelayRequests` separate. It counts a relay once after a [delivery or read receipt](../../../spec/outboundReceipt.md) supplies the delivery time. The queue row must match the outbound message and relay record by app, item, recipient and opportunity. The query uses the same database call as the final member count. Counting all accepted messages would include items that can still fail. Counting all relay labels would also include group arrival notices. The change leaves the actor actions, gates and digest inputs unchanged.

The [test](../../../packages/sim/test/full-app-actor-driver.integration.test.ts) uses seed 7, a simulated actor, two local members, three stored messages and PostgreSQL on port 54527. It gives the inbound request a fixed HTTP 200 response. It applies synthetic receipts through the outbound queue. No live request or model ran. A sent message and a delivery for the wrong booking left the count at zero. A delivered message advanced it to one. A later read of that message and a read of a separate relay produced two. The actor request count stayed at one.

Run `REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/sim/test/full-app-actor-driver.integration.test.ts`. The single relay case failed three assertions before the fix. All four cases passed after it. See `runs/network-review/checks/relay-totals-{red,green}.log`.

### Final seed 7 repeats

Use the same command and seed as the timing table. The following runs used the simulated judge. The message column counts confirmed receipts for all types. The relay column is a subset from the corrected query.

| Local result | Wall ms | Members | ntwrk proposals | Messages | Relay deliveries | Digest |
|---|---:|---:|---:|---:|---:|---|
| `world9.json` | 481580 | 49 | 7 | 178 | Unmeasured | `360bb0d44899156c` |
| `world10.json` | 253649 | 43 | 7 | 181 | Unmeasured | `40de8b910fc08efc` |
| `world11.json` | 343005 | 43 | 7 | 181 | Unmeasured | `40de8b910fc08efc` |
| `world12.json` | 418797 | 43 | 7 | 181 | 1 | `40de8b910fc08efc` |

All four runs passed all 43 blocking checks. The last three recorded four actual lane changes apiece. The final run used the new receipt query and separately counted one actor request. It did not complete a teen introduction. No run in this table met the time limit.

### Review a teen introduction after an alternate’s age pass expires

CR22 · medium. A reviewer could still select Approve after the staff age pass for an 18-year-old alternate expired. The service refused the decision. The [console query](../../../apps/observatory/src/sources/real.ts) now checks the age passes of all participants and alternates on the app. The [card](../../../apps/observatory/web/review.tsx) uses the existing block on approval. It counts each person once and refuses an unknown alternate. The [size rule](../../../spec/friendIntroAge.md) counts alternates toward the limit of six. A separate host cannot reach this card. The service refuses that role for a teen plan with or without a current pass.

The real PostgreSQL test used the Friends console login, two members aged 16 and 17 and an 18-year-old alternate. Before the fix, expiry left the card eligible. The browser rule also accepted a roster of seven. After the fix, expiry blocked approval, renewal cleared the block, six were eligible and seven were refused. The host control passed before and after. All 56 tests passed across the three files.

```sh
OBSERVATORY_PG_PORT=54527 OBSERVATORY_PG_DIR="$PWD/runs/network-review/postgres" OBSERVATORY_TEST_REQUIRE_RUNNING_PG=1 REQUIRE_PG=1 \
  node_modules/.bin/vitest run --project integration --maxWorkers=1 \
  apps/observatory/test/teen-minor-contacts.integration.test.ts apps/observatory/test/frontend-spec-parity.test.tsx \
  packages/network/test/teen-friend-intro.integration.test.ts
```

The local files are `runs/network-review/{before,after}/staff/alternate-test.log` and `alternate-expiry.{png,webm}` in those directories. Chromium 158.0.8127.18 replayed the observed eligibility states with synthetic members on the React review card at 1,040 by 818. Approve stayed enabled in the first recording. In the second it changed from enabled to disabled to enabled. The browser replay supplied the observed flag. The PostgreSQL test checked the flag independently. These deterministic checks used no live judge or external sends.

### Close an approved teen group after a failed check

CR23 · medium. In the [Observatory prototype](../../../prototype/observatory.html), confirm both participants’ age checks, lift the hold, resolve the report and approve the teen group. Record a failed age check for one participant. The member panel showed Failed. Judged still offered Stop before reveal for the same group. This was a prototype defect. The [service](../../../packages/network/src/network.ts) closes an ineligible group on its next [teen eligibility check](../../../spec/teenIntroSwitch.md#story-stop-each-teen-item-that-no-longer-passes-the-rule).

The prototype now uses its existing stop action for the affected open items when staff confirm a failure. It keeps other groups and past decisions intact. The card moves to Decided, with no active deadline. A later pass leaves it closed. The member history reads the current stage from the opportunity. The connection label no longer names a fixed stage. This follows the [age-check transition](../../../spec/models/safety_trust.md) and keeps the existing layout.

```sh
REQUIRE_BROWSER_AGENTS=1 node_modules/.bin/vitest run --project qa tests/qa/prototypes.qa.test.ts \
  --maxWorkers=1 --reporter=verbose -t 'prototype/observatory.html satisfies'
```

The [browser journey](../../../tests/qa/prototypes.qa.test.ts) first found one affected group under Judged after failure. It then found zero under Judged and one under Decided. The unrelated adult review still had its stop control. The final repeat verified closure after renewal. The selected journey passed with zero page errors and no external requests. Local Chromium 158.0.8127.18 used the same synthetic members and actions before and after, at 1,440 by 900. No service, live model or real staff account was used. Compare `runs/network-review/{before,after}/staff/teen-pass-lost.png`, `teen-pass-closed.png` and `teen-pass-lost.webm`. The logs in those directories are `review-sweep-test.log`, `review-sweep-browser.log` and the final `after/staff/review-sweep-final.log`.

### Keep the reviewed venue when staff edit a plan

CR24 · medium. The [prototype](../../../prototype/observatory.html) let staff replace the library in a held teen plan with a 21+ bar. Save edit changed the stored place and increased the revision. The inspector then showed the bar as approved at revision 3 for members aged 16 and 17. The [React card](../../../apps/observatory/web/review.tsx) and [service](../../../packages/network/src/network.ts) already limit these edits to wording. The [review decision](../../../spec/automatedReview.md#staff-approve-only-a-held-item-and-may-reject-any-open-item) uses the current revision.

The prototype now displays the reviewed place as a fact. Staff can edit the plan wording and approve it on the selected card. Cancel and a second click on Edit both discard the draft. A blank plan blocks approval. The approval still checks the current age results and holds. The repeat showed the edited title, Saturday tabletop group, at the original all-ages library on revision 2. Closing the group after a failed age check still passed in this run.

Run the command under CR23. The new case failed on the writable venue before the repair and passed after it. Chromium 158.0.8127.18 used the same synthetic roster, local prototype and 1,440 by 900 viewport. The prototype has a single wording field. This check does not exercise the app’s separate per-person explanations, live review or delivery. The local pairs under `runs/network-review/{before,after}/staff/` are `edit-teen-place.png`, `reviewed-teen-place.png` and `edit-teen-place.webm`. See `venue-edit-test.log`, `venue-edit-browser.log` and the final `after/staff/venue-edit-final.log`.
