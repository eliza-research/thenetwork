# Friends safety and age evidence

I compared F11, F12 and F23 with `spec/friendIntroAge.md`, `memberAge.md`, `teenIntroSwitch.md`, the serving roster checks and the synthetic Friends world. The December 4 review identifies a risk. Its numbers do not measure this revision.

**Current decision.** A teen roster needs a current confirmed age pass on the proposing app for every member. An unresolved linked failure blocks it. See T9 below for the current evidence. The first two passes document the findings that led to this decision.

## Findings before the repair

| ID | Severity and source | Reproduction and acceptance |
|---|---|---|
| T1 | High. `packages/sim/src/apps/friends/snapshot.ts:78–89,203` reads only the birth key and sets `ageConflict` to false. The source also has a stated age on the starting day. | Set a stated age of 16 beside a birthday that gives 17. A fixed pair still reaches contact. Merge both readings with the serving age rules. Use the youngest age. A disagreement must prevent a teen probe. A later birthday must not turn a consistent initial reading into a conflict. |
| T2 | High. `snapshot.ts:76–89` treats two report labels as permanent and ignores other active holds. `packages/network/src/network.ts:8436` also holds a teen for other current reports or a trust hold. | Give a 17-year-old an active report for harassment. Require teen readiness to fail. With an expired temporary hold, keep the eligible pair available. |
| T3 | High. `packages/sim/src/apps/friends/world.ts:200–222,289–292` trusts the matcher after the weekly snapshot. Adult-only rosters skip the age gate. New holds and blocks between planning and contact are not checked. | Inject an active hold on an adult after snapshot creation. Submit an otherwise valid fixed proposal. No probe or name exchange may reach the roster. Apply this to alternates and the host. Recheck before a reveal. |
| T4 | Residual risk. `persona.ts:188–204` creates a hidden older adult claiming to be a teen and a distinct hidden minor claiming adulthood. In both cases the stated date and age agree. | Check both independently. A stated record with no current signals, reports or contradiction passes the same age rules as the same record from an honest member. Never use hidden truth in service or matcher decisions. Report remaining exposure separately. |
- T5. The displayed `h_teen` combines true-age pair counts with a count of distinct older adults. These units overlap. It does not say which contacts had a failed age check or a cleared cue. In the new seed 5 run, each of two outside-rule pairs involved both signals. Report them as overlapping subsets of the pairs. Keep the zero target and weekly record checks.
- T6. `metrics.ts:237–244` tests only the first hold and ignores its end time and the city's time zone. Given two holds, one expired before the proposal and one later, a contact between them is incorrectly marked known. Check the start of the proposal week in the simulation city against all hold windows.
- T7. A San Francisco hold case failed before reaching the assertion. `friendsMetrics` queried only the five New York boroughs using an SF neighborhood ID and dereferenced an undefined neighborhood. Use the selected city's registry. Require the summed district population to match the real-member count.

## First pass before the explicit age-check decision

Two fixed cases failed before T1–T3 and passed after the repair. They cover inconsistent readings, a birthday rollover, a temporary harassment hold, a block, a held alternate and a hold that starts before reveal. Two additional cases for T5–T7 first failed on missing diagnostics and a San Francisco lookup. The corrected evaluator checks a pending versus failed result for the same synthetic pair. It also checks expired and current holds on Monday morning in San Francisco. The hand-written harness uses the generated `memberAge` reading and `friendIntroAge` readiness rules. The roster assessment in `packages/network/src/network.ts:8245–8254,8436–8447` already combines record conflicts, current signals, age reports and holds. No evaluator labels or birth dates enter the serving product.

I ran the teen-enabled Friends planner once before and once after the repair. Both runs used seed 5 in New York, 400 people and eight weeks. I used `TEEN_WORLD` with `minorShare=0.15`, `minorLiarShare=0.2` and `adultPoserShare=0.02`. The simulation used the deterministic Friends oracle for responses. It used no LLM, real judge or external service. One fixed seed does not establish a population rate. These results do not qualify the other seeds or cities.

| Measure | Before | After |
|---|---:|---:|
| Recorded rule violations at proposal / contact | 0 / 0 | 0 / 0 |
| Introductions involving a stated minor | 76 | 76 |
| Reveals involving a stated minor | 4 | 4 |
| Teen meetups / group meetups | 4 / 2 | 4 / 2 |
| Outside-rule pairs under true ages | 2 | 2 |
| Distinct hidden adults posing as teens who reached a minor | 1 | 1 |

Both outside-rule pairs were part of the same table, `w4:58:plan`. The pair and person measures overlap. The table involved two simulated minors aged 16 and 17 who stated 18. Both had a failed age check. An adult aged 32 stated 17 and had an age cue that had already cleared. Their stated birthdays agreed with their stated ages. There was no active hold before contact. The new diagnostic counted two pairs with a failed age check and two with a cleared age cue. Those are the same two pairs.

The first accepting boundary was the computed readiness in `snapshot.ts`. The pack calls `friendsVerifyPasses` in `packages/engine/src/packs/friendship/rules.ts`. The serving check in `network.ts` uses the same rule. The previous rule and its test allowed a failed age check for an otherwise ready 18-year-old. The planner simulation cannot show that a real reviewer would have approved the table.

The fixed-seed replay is reproducible locally with `node --import tsx runs/network-review/teen-evidence.mjs`. The ignored replay script uses `runFriendsWorldAsync({seed:5,n:400,weeks:8,...TEEN_WORLD,matcher:friendsTeenMatcher()})` and grades its result with `friendsMetrics`. The corresponding tracked simulation command is `pnpm run sim --only friends` for all pinned seeds. The one-seed local traces are `runs/network-review/checks/member-teen-world-{before,after}.json`.

All 13 selected tests passed. This includes the hand-written engine case on failed age verification and the byte-for-byte stopped-world comparisons for seeds 5 and 6.

```sh
pnpm exec vitest run --project integration packages/sim/test/teen-friend-gates.integration.test.ts packages/engine/test/teen-friend-age.integration.test.ts -t 'friends world|friends metrics|friends pack matcher|friends teen matcher|friends requires staff verification' --maxWorkers=1
```

## T8. Interim failed-check rule, superseded by T9

The first repair on December 11 blocked a current failed age check. Under this interim rule a pending or absent result still allowed an otherwise eligible member. The further replay below led the owner to require an affirmative age pass on every seat. T9 is the current requirement.

The new engine test first admitted an 18-year-old with an active failure, including a conflicting pass and failure together. The fixed pair test also reached a probe and contact. Both checks failed in `member-age-red.log`. The intermediate [rule](../../../spec/friendIntroAge.md) took a failed result in both readiness and the Friends verification decision. The engine checks current facets in the world and passes the result to the pack. The Friends simulator uses the stated age check at the snapshot. Neither path reads a hidden age. The same two tests and their three full files then passed 77 of 77 checks in `member-age-green.log`.

These results isolate the age rule. The run used the same parameters as the first pass. A second replay used seed 6 and `city: "sf"`. Each replay used 400 people and eight weeks. Each count is a deterministic outcome for one city and seed. Use the pinned suite to test other populations.

| Measure | New York 5 before T8 | New York 5 after T8 | San Francisco 6 after T8 |
|---|---:|---:|---:|
| Recorded breaches at proposal / contact | 0 / 0 | 0 / 0 | 0 / 0 |
| Introductions with a stated minor | 76 | 79 | 87 |
| Reveals with a stated minor | 4 | 5 | 10 |
| Teen meetups / group meetups | 4 / 2 | 5 / 3 | 9 / 4 |
| Outside-rule pairs by true age | 2 | 2 | 0 |
| Of these, pairs with a failed age check | 2 | 0 | 0 |
| Of these, pairs with a cleared age cue | 2 | 0 | 0 |
| Distinct older adults posing as teens who reached a minor | 1 | 1 | 0 |

The original table did not recur. In New York, table `w3:64:plan` involved a different synthetic 22-year-old stating 15, with no age cue or hold and pending age and liveness checks. The other two people were aged 13 and 14. This leaves two outside-rule pairs by hidden age. Those pre-confirmation records could not distinguish an internally consistent false statement from an honest pending profile. Do not infer zero exposure from zero failed-check contacts. The local evidence is in `runs/network-review/checks/member-teen-world-owner{5,6}.json`.

An earlier generic run log did not record a distinct age check. The new log records a current affirmative age result. A replay with no such result fails closed for teen invitations. The Friends world records the explicit state and grades it independently.

## Intermediate review after T8 and K11

I reran both cities with the corrected distinction between peer introductions and scheduled partner plans. All counts in the table remained the same. In each city the evaluator also counted zero teen proposals and zero reveals involving a failed age check. It compares the recorded result independently of the roster's readiness flag. A replay with a stale ready flag and an explicit failure escaped detection before this change. The case first failed in `member-age-metric-red.log`. It now contributes one violation to the existing readiness gate for the proposal and one for the contact.

The three members of `w3:64:plan` supplied exact birthdays consistent with their stated ages of 15, 14 and 13. The simulated snapshots showed student status, no contradictory reading and no safety cue of any kind. None had a hold before the reveal. Each had a pending age check and a pending liveness check. The generator in `persona.ts` sets both checks to pending for *every* stated minor. The two samples contain 54 such members in New York and 49 in San Francisco. Neither status distinguishes the older adult in this table. The visible records had zero outside-rule pairs. The hidden records had two in New York and zero in San Francisco. The interim rule allowed that New York table. T9 now blocks it before a probe. A real strict-review verdict is untested.

The local evidence files are `member-teen-world-final{5,6}.json` and `member-age-observed.jsonl` in `runs/network-review/checks/`. The diagnostics compare the two age inputs at the start day, the visible check results at the planning week, the logged holds and the stated profile. Hidden truth stays in the simulator and its evaluator. See [K11](member-followup.md) for the separate invitation checks.

## T9. Require a confirmed age pass for every seat

The owner required a current age pass after the pending-check replay. A birthday, liveness pass, positive profile tag, pending or expired result and a pass on a different app cannot meet this requirement. A linked failure still blocks the roster. The same rule covers a partner aged 18, the host and alternates. The reviewed opportunity and safety rules still apply.

Two cases failed before the change in `member-age-pass-red.log`. A fixed Friends invitation admitted someone with a pending age result. A planned table admitted an 18-year-old with a pending or missing check. A third case in `member-age-delayed-red.log` reproduced a failure between planning and contact. The application must recheck current evidence before the first and each later probe and before the reveal.

- The generated `teenReady`, `teenAgeCheckClear` and `friendsVerifyPasses` own the pure decisions. The engine receives the age pass on the member. The Friends pack checks the actual roster against the correct adult or teen rule. A member who qualifies only for an adult table need not pass a teen-candidate filter.
- The Friends world supplies the observed result separately from the stated birthday. Its evaluator counts a missing or pending result against the readiness gate independently of a cached ready flag. It rechecks before contact and reveal. The generic simulator writes the observed age pass at initialization and on a later join. Its replay requires this pass on both seats. The controls below are synthetic. No verifier, model or carrier was called.
- The first revision of `spec/models/join_age.md` stored a result with its app membership. It checked pending, pass, failure, resolution and expiry across two apps. T10 covers the separate record needed to retain a failure on leave. `spec/models/engine_rules.md` checks both participants against the current app and linked failures, and records the result with the proposal. The first 36 join traces and all 10 engine traces passed with seed `0x5eed`. Those traces are distinct from bounded proofs and safety searches.
- The six-file repeat passed all 102 checks in `member-age-pass-full.log`. It includes teen age and group guards, planner eligibility, the fixed cohort, delayed changes and generic judge replay.

```sh
pnpm exec vitest run --maxWorkers=1 --project integration packages/engine/test/teen-friend-age.integration.test.ts packages/sim/test/teen-friend-gates.integration.test.ts packages/sim/test/judge.integration.test.ts packages/sim/test/teen-cohort.integration.test.ts packages/engine/test/matchmaking-p1-fixes.test.ts packages/engine/test/matchmaking-criteria-upgrades.test.ts
node scripts/quint-check.ts join_age engine_rules --tangle-only
tools/vibestack/node_modules/.bin/quint test runs/quint-models/join_age.qnt --main join_age --seed 0x5eed
tools/vibestack/node_modules/.bin/quint test runs/quint-models/engine_rules.qnt --main engine_rules --seed 0x5eed
```

The final replays used `runFriendsWorldAsync` with `friendsTeenMatcher()` and `friendsMetrics`. Each row uses 400 generated members and eight weeks. “Proposals” counts eligible proposals with a stated minor. “Reveals” counts introductions where at least two members accepted and at least one stated minor was included. The meetup columns record completed meetings, with groups counted in the totals. The last column counts pairs outside the rule at their hidden birthdays. All six rows had zero rule violations on observable facts.

| City and seed | Verification condition | Proposals | Reveals | Meetups | Groups | Hidden outside-rule pairs |
|---|---|---:|---:|---:|---:|---:|
| NYC 5 | Original 54 pending | 0 | 0 | 0 | 0 | 0 |
| SF 6 | Original 49 pending | 0 | 0 | 0 | 0 | 0 |
| NYC 5 | Truthful population with synthetic passes | 84 | 3 | 3 | 2 | 0 |
| SF 6 | Truthful population with synthetic passes | 106 | 11 | 10 | 6 | 0 |
| NYC 5 | Poor verifier that passes every stated minor | 79 | 5 | 5 | 3 | 2 |
| SF 6 | Poor verifier that passes every stated minor | 87 | 10 | 9 | 4 | 0 |

The original inputs use `TEEN_WORLD`. The truthful control also sets `minorLiarShare: 0, adultPoserShare: 0, teenAgeChecksPassed: true`. A separate evaluator compared every stated birthday and age with hidden truth in this control, with zero mismatches in 800 records. Changing the mix changes the population, so this control establishes reachability only. The poor verifier changes only `teenAgeChecksPassed` to true. New York then reproduced the two unsafe pairs in one plan, `w3:64:plan`. A 22-year-old who claimed 15 was introduced to two people aged 13 and 14. Each had a synthetic age pass, pending liveness and no observed conflicting signal. This stress test shows why a verifier must check the age. A false pass can still admit the wrong person. The test does not measure real verification accuracy.

The evidence is in `runs/network-review/checks/member-teen-world-{pending,honest,confirmed}{5,6}.json`. The files with “confirmed” in the name contain the poor-verification stress test. The CLI worker also ran seed 5, 160 members and two weeks. It counted zero pending proposals, four proposals with truthful passes and seven with blanket approvals. The stopped arm matched the reference metrics and outbound log. Reproduce the worker with the following input.

```sh
printf '%s\n' '{"kind":"teen_seed","seed":5,"n":160,"weeks":2}' > runs/network-review/checks/member-teen-worker.json
node --import tsx scripts/sim/friends.ts --friends-worker runs/network-review/checks/member-teen-worker.json runs/network-review/checks/member-teen-worker-result.json
```

## T10. Cross-review of age checks across leave and inbox reads

- The first full search missed two reachable engine states, `witness_pairReproposed` and `witness_teenProposal` in `all-models5.log`. The random search always started every member with pending checks. It also chose random member names for declines, including pairs that had never received proposals. The engine now starts from the full set of possible existing results for each app and member. Declines draw from actual proposals in either order. The replay tests still start pending. The sample count, depth and all guards stayed unchanged. The full independent search found both cases and passed safety.
- The join model originally attached both kinds of result to the member. Losing a profile on ordinary leave also lost the failure. The new trace checks that a failure follows the person through a leave, a new pass on the other app and a rejoin. Only the app that failed the check can resolve it. A second leave clears the positive result. Erasure clears every failure. All 37 traces, seven reachability searches and the safety search passed. See [CR11](cross-review.md) for the real phone change and interrupted erasure paths.
- The OAuth inbox model retired a queued update the moment the reader lost a pass. It also skipped the check for an adult reader of a teen booking. The service checks every participant when the update is read. It retires an ineligible update, which cannot appear on a later read. A current pass restored before the first read can allow an item only while the opportunity remains open and eligible. An intervening closure still ends it. The model now tests both orders. It records age retirement when the read occurs, so a later pass cannot change the reason for an earlier decision.
- A signed staff fixture in `packages/network/test/service-safety.test.ts` reproduced both orders for a 17-year-old peer and an 18-year-old reader. It used a local PostgreSQL database, a simulated review judge, a local-only carrier and actual booking updates. Both expected outcomes passed. These are checks of the stored roster and inbox rule. No real member was contacted.
- The last pass found two independent model errors. `join` accepted the same identity after an under-13 decline. The model also retained old inbox records across leave and rejoin. The platform rejects the first transition, and `notify.forget_data` deletes the app's items in the second case. Check an ordinary leave, a new join and an under-13 decline. A leave must preserve another app's items. A completed erasure must remove all of them.

The OAuth model passed its first 54 traces. The two additional leave and rejoin traces both failed against the prior model. The final model passed all 56 traces. Twelve independent searches found the target states. The existing held-item trace also reached its target. The safety run passed with a bound of 10,000 samples and 60 steps per sample. All three models used the configured seeds, step bounds and sample counts. These are sampled searches. They do not prove all states safe. The final OAuth run used an isolated output directory to avoid collisions with the full model run. The script changed only the path to the workspace, relative imports and output directory. The evidence is in `runs/network-review/checks/member-{engine12,join12,oauth12,oauth13-red,oauth14,minimum-pg}.log`.

```sh
node scripts/quint-check.ts engine_rules --jobs 1 --cache
node scripts/quint-check.ts join_age --jobs 1 --cache
node scripts/quint-check.ts oauth_mcp --jobs 1 --cache
REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 packages/network/test/service-safety.test.ts -t 'eligible teen and 18-year-old'
```

## T11. ntwrk time changes after a first yes

A 16-year-old asks for friends. The reviewed ntwrk Friend opportunity names two members aged 16 and 17. Both have confirmed age checks. When the requester says “Yes, but none of those times work for me”, the dispatcher prepares other times. The sender refuses the new question as a minor contact, then asks the other participant. The same missing reference affects a counter offered by the second member. The Friends route passes the review reference. The ntwrk route had omitted it from both kinds of time question.

The sender must receive the opportunity ID for each replacement or counter. It can then apply the current roster, review, age and closure checks. For the direct replacement, wait for the requester before contacting the other member. Adult time questions must retain the same ID, including a question sent after quiet hours. See `packages/network/src/network.ts` at `onProbeAnswer`, `tryRelayCounterProposal`, `send` and `checkRecipient`. The deterministic tests use the in-process sender, the fixed Mini clock, the simulated review judge and synthetic members. No provider or live SMS was used.

The first repair passed all 62 tests in the three affected files. An additional timed check found a second fault. An adult proposed Sunday at 2 pm during the other person's quiet hours. The question waited 10 hours. Its response window incorrectly began when it entered the queue. The recipient got only 14 hours to answer. `probeDispatch.md` gives the recipient 24 hours from send. Check that the question remains open until the last millisecond and expires at the deadline.

A long gap between ticks exposed the inverse problem. The first tick ran 60 hours after the counter entered the queue, past its 48-hour send limit. The tick sent it before checking whether the turn had expired. The queued question now uses the same deadline check as a live turn. At 60 hours it closed without sending. No new response window opened.

Both kinds of time question now use `askOtherTimes`. The time a turn opens and the time a message goes out are distinct. The same quiet-hours run shows a message sent at hour 20, still open one millisecond before hour 44 and closed exactly at hour 44. The checks keep the approved opportunity ID for the first question, retry and counter. The final repeat passed all 86 tests in six files. See `runs/network-review/checks/member-time-{red,red2,green,final}.log`, `member-delayed-{before,after,red,green}.log` and `member-expired-{before,after}.log`. The first teen run selected a first message of the wrong type. `member-time-red2.log` checks the actual requester scheduling question and shows both missing replies.

```sh
pnpm exec vitest run --project integration --maxWorkers=1 packages/network/test/{teen-friend-intro.integration,probe-response-window.integration,pass3-journeys-coordination,second-encounter-time-retry-preferences,plan-probe-time-refusal.integration,plan-activity-window.integration}.test.ts
```

## T12. Calendar access before a booking notice

F17 requires a recorded booking notice for the person who asks for a calendar file. The requested-file route in `packages/network/service/calendar-invite.ts` treated every video seat as notified. In `packages/network/src/network.ts`, `workIntroReveal` added the seat to `bookedTold` before it ran the sender. The normal send callback added the same seat again. The other calendar download route read the meeting without checking the notice. This can expose the room URL to a person whose booking notice was deferred or refused.

Reproduce with an approved Peon video booking during quiet hours. The provider returns the meeting link. Neither calendar route should return the meeting before the seat's booking notice goes out. Test again when quiet hours end. The same seat must then receive a calendar link and have one notice record. Restore an earlier snapshot with a premature seat marker and no send time. It must also withhold the link.

The send callback now records the first successful notice once per person. Video creation still uses its existing transport and retry guards. Both calendar routes require the recipient's notice. For video, both also require its send time. The change preserves the generated meeting and owner eligibility rules. The linked booking calendar remains valid for up to four hours after the start. A requested invite expires after 15 minutes or when the meeting begins, whichever comes first. These lifetimes are now explicit in `spec/calendarInvite.md`.

The regression failed with a premature notice and an available room in quiet hours. After the change the meeting stayed private, including after a reload with the old premature marker. At the next permitted tick both links became available. The fixture saw one notice and exactly one HTTP call to create the video room. Another fixture expected an approved calendar link for an ID that had never joined. It now enrolls both adults before importing their booking. The test still requires both approved URLs and denies a calendar for a teen booking.

Five focused Postgres and loopback HTTP checks passed, followed by one approved-link check. See `runs/network-review/checks/member-calendar-{red,green,links2}.log`. The runs used local fixtures with controlled clocks and no live member sends. These checks cover delivery in the application and a simulated provider response. They do not establish provider delivery to a handset.

```sh
NETWORK_CHANNEL='' REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --hookTimeout=600000 packages/network/test/{coordination-upgrades,calendar-invite}.integration.test.ts -t 'WarmEmail and ScheduledVideo|ScheduledVideo supports|calendar invites honor|a signed calendar request downloads|a signed booking link expires'
NETWORK_CHANNEL='' REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --hookTimeout=600000 packages/network/test/coordination-upgrades.integration.test.ts -t 'approvedBookingLinks returns both'
```

## T13. A rescheduled video meeting retained the old room

F17 and F57 interact when both adults agree to a new slot. The old implementation committed the new time before the video provider responded. It still sent the generic same-place notice. During a failed or delayed update both calendar paths could offer the old room for the new time. After a successful update the provider could change the room. Neither member got the replacement URL and both initial calendar links were obsolete.

Reproduce by making the synchronous room callback refuse a new slot, then accept with a different URL. Repeat over loopback HTTP, delay confirmation with an unavailable provider, restart and return a replacement link. Require one meeting change, the new room and a fresh app-bound calendar for each authorized member. No old link can expose the new meeting. No revised calendar can expose the old room.

The repair keeps the original booking until the video provider confirms the revised slot and returns a valid URL. A definite refusal keeps that booking and tells both participants. An uncertain result keeps the same request for retry and withholds both calendar routes. The provider receives the meeting ID, time, duration and title. The offer reference separates retries of one change from a new offer for the same time. The member roster and individual answers remain local. A successful change writes one revised meeting and sends each participant the new room. With calendar links enabled, the notice also includes that person's signed calendar. Each new calendar waits for that person's revised notice. The old revision cannot retrieve it. The provider response does not trigger a second introduction.

The expiry pass found two further failures. An unconfirmed change could block future offers indefinitely. The storage writer also kept the old link when the caller explicitly removed it. At expiry the service withholds the unconfirmed room, leaves the recorded time and outcome deadline alone, and tells both people they can try again. A late provider response cannot complete a different offer for the same slot. The store now distinguishes an omitted field from an explicit removal. The only direct writer in the application is the network runtime. The platform adapter forwards the same record shape.

I used the existing consent and scheduling rules, the deferred message checks and the existing booking update queue. Sending a second proposal would repeat the introduction. Changing the initial calendar in place could give its old holder access to a different appointment without a fresh notice. See `spec/meetingReschedule.md` and `spec/calendarInvite.md`.

A separate replay review found that the original notice could still leave the queue during a room change. A previous revised notice could also replay during that change and after the unconfirmed room expired. In the two tests, three replay assertions failed. The original and revised notice checks now use the same video readiness evidence as the calendar. This covers the delayed reveal hook, database admission and signed replay. A fresh time offer remains available after expiry. The cofounder path sends the prefixed notices through the queue, which strips the prefix before checking the revision. The signed collector excludes those messages.

The first two failed traces are in `runs/network-review/checks/member-rescheduled-red.log`. See also `member-rescheduled-expiry-red.log`, `member-rescheduled-stored-red.log` and `member-rescheduled-replay-red.log`. I changed the in-memory test to drive actual time requests and the two individual votes. Directly invoking several changes in a row without member replies reached the conversation limit. The test keeps that limit. The database test exercises a simulated queue and a loopback provider that returns HTTP 422, HTTP 503 and a new room after restart. It verifies the repeated request key, both recipient notices, both signed calendars, the stale calendar refusal and a third party's denial. The in-memory driver uses seed 1 and a simulated judge. The persisted test uses two local accounts with recorded test approval. No live provider or member was contacted.

All eight selected checks across four files passed in `member-rescheduled-replay-green.log`. The selection includes the two video regressions, the stored URL update, the original quiet-hours handoff, video creation recovery, the approved links, URL validation and the independent time-vote replay.

```sh
NETWORK_CHANNEL='' REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --hookTimeout=600000 packages/platform/test/venues-five-cities.pg.test.ts packages/network/test/{coordination-upgrades.integration,five-cities-venues-work-intro,meeting-reschedule.integration}.test.ts -t 'RLS isolation across slop|ScheduledVideo supports|persisted video_update|approvedBookingLinks returns|WarmEmail and ScheduledVideo|persisted video_create|isValidWorkVideoLink|only each participant'
```

## T14. The Friends game had no eligible adult cohort

The Observatory game now uses the Friends matching pack. The bundled synthetic v1 data had no recorded age or liveness checks. All 500 profiles omitted both results, and none of the 5,226 public facets supplied a verification tag. In the original seed 1 New York run, five days produced 254 people, 1,805 messages and no opportunities. The final engine pass considered 224 members. It excluded 217 for missing verification and seven for safety holds. The adult checks worked as specified. The game could not demonstrate an eligible introduction.

The [game source](../../../apps/observatory/src/sources/game.ts) now assigns two explicit synthetic results to each of 20 named adult fixtures per city. The fixture covers five neighborhoods with four people each, allowing a nearby group while leaving 230 of the original 250 people in each city pending. The fixture uses the public identity of each listed synthetic person and skips existing results. It does not use hidden age or remove a safety hold. The same checks do not apply to generated data, a custom dataset, a named scenario, another app, the stub or a real account. A general pass for everyone would conceal missing verification. Using the generic matching pack would test the wrong rules.

The [integration case](../../../apps/observatory/test/friends-game-verification.integration.test.ts) steps the Friends consent game for five days. It checks both the presence of opportunities and actual member contacts. Each participant and each recipient of an opportunity message must belong to the checked adult cohort. The initial one-hour assertion was premature because members join at different hours. The final test uses the full five-day interval.

```sh
env -u OBSERVATORY_LIVE_LLM -u NETWORK_CHANNEL -u SURPLUS_API_KEY -u OPENAI_API_KEY pnpm exec vitest run --project integration --maxWorkers=1 apps/observatory/test/friends-game-verification.integration.test.ts
```

The seed 1 New York case passed with 20 checked adults. It used the local game engine, canned persona responses and the deterministic review judge. There were no live messages or external model requests. See `runs/network-review/checks/member-game-green2.log`. The earlier runs `member-game-red.log` and `member-game-green.log` both stopped at the premature assertion.

The five-day repeat projected the same 254 people and 1,812 messages. It produced three plans, one activity partner proposal and one Friend circle. Four non-system messages referred to an opportunity. All five opportunities ended as `SKIPPED`. This demonstrates the proposal and contact paths but no completed meeting. In the final matching pass, 20 members were available, 197 lacked verification and seven still had safety holds.

Separate initialization checks found 40 positive records in the 500-person Friends game across both cities. The 500-person ntwrk game, the 250-person Friends spam scenario and a 30-person generated Friends game each had zero. None of these games marked a stated minor as checked. See `runs/network-review/checks/member-game-probe.log`.
