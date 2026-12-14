# Opportunity closure and routing

I compared F13, F17–F19 and F29 with the active model and the serving shell. The dedicated sender uses the Clock. The tests below use the deterministic in-process channel and review fixture. They do not send real messages.

## First pass

- O1. High. `network.ts:5025–5042` can suggest a nearby activity partner after two people separately ask for ideas. Neither person asked for an introduction. The resulting opportunity has `origin=plans` but no group plan or requester. The generic close at line 7182 exempts every such origin from partial release, so no path tells a consenting member that the invitation expired. Ask for weekend ideas twice in the same area. Approve the anonymous invitation. Accept for only one member. Expect one neutral release after expiry, no meeting, and no outstanding reply after restart.
- O2. High. A changed public listing closes the reviewed event in `network.ts:5736,6437,8867,9088,9604`. The close omits the release flag. A contacted member who accepted can be left waiting. Change a listing after the first acceptance. Expect the same private notice as other failed offers, without a stale event link.

## Repairs and repeat review

1. The close path now recognizes a local activity partner as a system proposal when there is no requester or group plan. A group still uses its own fallback copy. A requester still gets the requester notice.
2. Every public event invalidation after review now requests partial release. The lifecycle rule checks the stage, prior contact and acceptance. The queue still applies opt-out and safety rules. A changed listing before acceptance does not create a cancellation message.
3. I checked direct requests, single-player suggestions, full group proposals, partial acceptance, staff closure, review expiry and the terminal-state guard. I retained the existing terminal guard and the member-specific cancellation path. A global rule to notify every participant could disclose an invitation to an uncontacted member. A check in the expiry timer alone would miss a changed event during dispatch.

The two new cases first failed with no release instead of one. The rerun passed all five selected cases. The other three checked ordinary expiry, STOP after expiry and quorum failure. See the local logs under `runs/network-review/checks/member-{plans-before,event-before,event-after}.log`. Replay with Node 26 and a local PostgreSQL template on port 54339.

```sh
pnpm exec vitest run --project integration packages/network/test/{service,partial-acceptance-expiry.integration}.test.ts -t 'the Network releases|moved after acceptance' --maxWorkers=1
```

## Decision on closure messages

The owner asked for judgment on the mismatch between the retained model and the service. I kept the serving rule. The person who closes a standing request gets their own acknowledgment. A contacted partner who already said yes gets one neutral release on that close. When the requester only becomes unavailable, the partner gets no added release. An unresolved system proposal releases the contacted members who said yes. A block never sends that release. The separate minor closure rule can release a contacted adult without identifying another person or disclosing the reason.

The model previously treated any accepted reply on an ordinary close as sufficient. The revised `closeRequest` action distinguishes an explicit cancellation. The independent obligation checks for a missing or extra release, a deferred notice and the absence of a waiting message to the person who cancelled. The new cancellation trace and the other 65 opportunity traces passed on seed `0x5eed`. The model still abstracts a pause that withdraws a pending request. It does not prove equivalence for every group or reply state.

Sending a release on all ordinary closures risks confirming a request to someone outside those rules. Removing the release would leave accepted people waiting after an explicit cancellation. The narrower rule keeps the useful notification and matches the existing API.

## SD-030 and SD-140 · Invitation history

The opportunity can end without evidence that anyone ignored it. Before this change, a held or refused first invitation recorded an unanswered probe. The matching engine also applied the category cooldown to both members. A real refusal after the other person agreed produced the same expired interaction. The separate pair restriction did record that refusal.

The Network now uses the receipt for the exact question. The provider must accept it by the deadline, and the receipt must be available when the question expires. An immediate simulated delivery uses its recorded delivery time. A queue hold, refusal or later acceptance leaves an empty `noResponse` list. A delivered question without a definitive reply records only its recipient. A clarification clears the separate outreach count under F28 and leaves the original question open. A later receipt can update F28 without rewriting the closed interaction.

A direct refusal keeps the member and the reply time. A block alone supplies neither a refusal nor a reason to apply a cooldown. If an alternate replaces the member who said no, the original pair restriction stays in force. The new pair gets its own result. This keeps [matching history](../../../spec/matchingHistory.md) and the [weekly monitor](../../../spec/weeklyBias.md) aligned. Recording every closure as a refusal would penalize safety actions. Applying the earlier refusal to a new roster would associate two people who never had an offer together.

The following checks used Node 26.13.0, Mini seed 1, the deterministic review fixture and local PostgreSQL. The queue tests used a simulated carrier and signed requests. No model or live provider was called. The examples are fixed checks with exact expected outcomes.

| Check | Before | After |
| --- | --- | --- |
| Friends queue, six cases | Four failed. The three expiry records lacked recipient evidence and the signed refusal was lost. | All six passed. Sent, held and refused messages produced one, zero and zero unanswered recipients. The signed refusal named only its sender. |
| Probe windows, group plans, replacements and dating outcomes | Nine of 35 failed. The dating monitor fixture recorded zero of 30 actual refusals as declines. | All 83 cases in the expanded run passed. The monitor counted 30 refusals, 34 positive outcomes and 30 negative outcomes. A replacement who timed out did not inherit the earlier refusal. |
| Peon signed manager answer | The first timestamp implementation used the manager ID for the refusal time and the job seat ID for the refusal. The new decline check failed. | Both selected answers passed. A yes booked the introduction. A no closed it and the matching engine received the job seat ID for both fields. |

Replay against the existing local test cluster. See `runs/network-review/checks/probe-history-{pg,mini,peon}-{red,green}.log`.

```sh
export OBSERVATORY_PG_PORT=54527 OBSERVATORY_PG_DIR="$PWD/runs/network-review/postgres"
export LIVE_TEST_DROP_SIGNED_FIXTURE_DB=1 LIVE_TEST_EXISTING_POSTGRES_ONLY=1 REQUIRE_PG=1
pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/probe-roster-queue.integration.test.ts
pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/{probe-response-window.integration,plan-probe-expiry-window,slop-standing-monitor.integration,probe-replacement-consent.integration,unanswered-invitations.integration,probe-consent-withdrawal.integration,probe-late-answer.integration}.test.ts
pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/peon-candidate-search.integration.test.ts -t 'fresh receipt can book the same introduction'
```

## O3. SD-006 counted a collected booking as delivered

The [settlement rule](../../../spec/meetingSettlement.md) requires delivery before confirmation. The Network set `bookedAt` and `bookedTold` when it collected the message. A queue hold, a missing signed receipt or an undelivered change could still add the participant to `confirmed` and emit a confirmation. The [opportunity model](../../../spec/models/opportunity.md) retained this counterexample outside its safety check.

Three [signed Friends cases](../../../packages/network/test/calendar-invite.integration.test.ts) failed before the repair. At hour 48 the service counted both a held message and one received only 47 hours earlier. It also counted an immediate affirmative before a signed receipt. When a new venue superseded a delivered address, it counted the participant whose new notice was still held. Each case uses two adults in New York, an injected Clock, a local Postgres database, a simulated carrier and a deterministic judge. No live provider or model runs in these cases.

The [runtime](../../../packages/network/service/runtime.ts) reuses the app-scoped booking query. The key identifies a member, opportunity and schedule revision. Missing and ambiguous receipts cannot qualify. A turn needs only its current booked reply. A tick batches unresolved seats when the meeting starts or when 48 hours could have elapsed. The [Network](../../../packages/network/src/network.ts) checks the current positive receipt again before changing confirmation state. An early yes gets no acknowledgment and leaves room for a later reply. A later delivery extends the normal reply slot to the end of the same window. Cancellation remains available independently.

This uses provider acceptance as the product's delivery evidence. It cannot prove the person saw the message. For a late positive receipt on an expired signed reply, the [outbound policy](../../../spec/outboundReceipt.md) preserves the collection time as the recorded send time. A held or expired message with no positive receipt still cannot confirm. Looking up every scheduled seat on each inbound turn would add work unrelated to the reply. Reusing the first receipt across changes would count an old address.

```sh
REQUIRE_PG=1 pnpm exec vitest run --project integration packages/network/test/calendar-invite.integration.test.ts --maxWorkers=1 -t 'silent confirmation waits|explicit confirmation requires|cannot confirm a revised venue'
```

All three cases failed on the old code. All three passed after the repair. A second run also checked the reply slot half an hour after the original deadline and passed all three cases. Local logs are `runs/network-review/checks/member-sd006-{red,green,final}.log`. The 42 filtered tests were outside this repeat.

## O4. The group model counted a reply after its own deadline

The [group model](../../../spec/models/plan_run.md) checked the individual 48-hour limit during a tick. An inbound reply before the next tick could bypass that check. I replayed four invitations with a quorum of three. At the individual deadline, two people had already accepted. A third yes booked the group and a no recorded a refusal. When three people had accepted, a fourth yes could still reveal the roster.

The answer step now checks the signed receive time against the individual window first. It expires that invitation before it can record a reply. The group still uses processing time for the overall deadline and the late-join cutoff. A single clock for both checks would reject a timely reply that the service processed late. Checking only the group deadline would leave the individual window open too long.

The [dispatch rule](../../../spec/planDispatch.md) requires provider acceptance for the exact invitation. The group model assumes that evidence for an incoming answer. The service checks it. An invitation starts its own window when the Network collects it. A later provider receipt does not extend that window. The separate booking confirmation clock in O3 starts at the positive receipt. The [crew model](../../../spec/models/plan_crew.md) checks a current receipt for a repeat offer. Its private votes do not write matching history.

On seed `0x5eed`, the three new expiry traces failed before the change. The four controls passed. After the correction, all eight focused traces passed, including an additional case with a delayed signed reply. The local logs are `runs/network-review/checks/probe-history-plan-{red,green}.log`.

The dedicated run passed type checking, 20 traces, seven independent searches for reachable states and the safety check. The safety limit stayed at 50,000 samples of up to 40 steps. These are bounded checks. The command took 676 seconds on a shared host. See `probe-history-plan-budget.log` in the same directory.

Six PostgreSQL cases passed with a simulated carrier, signed service turns and staff approval after a hold. The original private survey case still passed. For five timing cases, the queue held the invitations for one hour. At 48 hours from collection, a yes could neither book nor join. A no at that time recorded no refusal. A signed response one millisecond earlier counted even when the service processed it at the deadline. A yes booked and a no recorded the exact signed time. The first fixture lacked the member profiles and stated hours for the two booking controls. I added the existing hike fixture's interests, area and availability, then repeated all six cases. See `probe-history-plan-signed{,-ready}.log`.

```sh
node scripts/quint-check.ts plan_run --cache --jobs 3
REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/plan-probe-delivery.integration.test.ts
```

### SD-479 remains a notification decision

I used six adults in Mini with seed 1. Staff approved four invitees and one alternate after the deterministic judge held the plan. Three invitees accepted and received the roster. An outsider and the alternate without an invitation then each said yes. Neither joined or received a roster. The fourth invitee accepted in time and received the four-person roster. The first three people got no immediate second notice. The [booking notice rule](../../../spec/meetingReschedule.md) keeps the earlier notice valid when someone joins. The [open issue](model-limits.md) concerns whether to send another notice. I left that decision open. The local replay is `runs/network-review/checks/probe-history-sd479.log`.

## O5. A written reply could answer a held pair invitation

I used a reviewed pair and a held outbound queue in PostgreSQL. The signed Friends reply “Yes I am in” made the first member available. The signed ntwrk reply “No thanks” made the first member unavailable. In both cases the simulated carrier had received no send request for that invitation. The service already separates reaction events from messages. A short text such as “OK” already needed a receipt and an uninterrupted exchange. Longer answers bypassed that check.

The [reply rule](../../../spec/probeReply.md) now checks the exact question before the [Network](../../../packages/network/src/network.ts) interprets a regular reply. The provider must have accepted the question by the signed receive time. A future receive time cannot qualify. Reusing the first receipt for a new time question would allow a choice before the member received those times. Applying the extra restrictions for short replies to every answer would prevent a clear answer after a clarification.

Both signed cases failed before the fix. They passed after it. Each test released the queue and observed one simulated provider send. A delayed reply received before acceptance and a reply dated in the future left the same question open. A current yes made the sender available. A current no recorded the sender and the signed refusal time. A separate Mini case held the second invitation after the first member accepted. The second yes led to zero bookings and no reveal while held. A fresh answer after acceptance booked one meeting.

The first fix also blocked a valid withdrawal. The member had said yes to meeting but needed different times. While that new question waited for delivery, a direct “No thanks” failed to withdraw the original consent. After 24 hours and a yes from the other member, Mini booked a meeting. The Network now keeps the original signed consent time. A complete refusal received at or after that consent can withdraw it during the same pending time question. A roster change clears the timestamp for each person who must answer again. Erasure removes it. After the repair the same replay closed the introduction with one withdrawal and zero meetings.

I tested the withdrawal after restart. The first yes arrived one second before processing. A refusal one millisecond before that yes, a future refusal, a time objection and a time pick left the question open. A refusal one millisecond after the yes withdrew consent. In the positive time control the first choice counted after its own receipt. All three reaction controls left the invitation open. The alternate notice test had expected the new time question to lack an opportunity ID. It now checks the exact reviewed ID and still requires the pending alternate's name to stay private.

I ran six files with one worker. All 110 cases passed. After I added the second-member reveal case, all six focused receipt checks passed. The other 15 cases in that file were outside the repeat. These checks used Node 26.13.0, Mini seed 1, deterministic review, signed service turns, local PostgreSQL and a simulated provider. No live message or model call was made.

```sh
REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/{invite-notice-alternate,probe-response-window,probe-ack-reply,probe-consent-withdrawal,probe-replacement-consent,probe-roster-queue}.integration.test.ts
pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/probe-response-window.integration.test.ts -t 'receipt before a member'
```

See the local logs under `runs/network-review/checks/probe-history-` with suffixes `pair-{red,green}.log`, `withdraw-{check,confirm}.log`, `retry-check.log` and `retry-signed-{red,all,final}.log`.

### Signed callers that started with no delivery record

The full calendar fixture copied a pending question from Mini into PostgreSQL. The service had never sent that question. With the new guard the booking reply had no calendar details. Forty-four calendar cases stopped at that setup step. The calendar scheduling test also stayed in probing. I preserved the receipt requirement. Both fixtures now pass the exact question, message ID, opportunity, recipient and send time to the test adapter before the second member answers. The [calendar invitation fixture](../../../packages/network/test/calendar-invite.integration.test.ts) checks one provider acceptance before a later hold on booking notices. The [scheduling fixture](../../../packages/network/test/calendar-scheduling.integration.test.ts) uses the existing dry-run adapter.

Two signed [offered-time cases](../../../packages/network/test/probe-offered-slots-fixture.ts) also failed at the same boundary. One choice failed to book. One refusal after clarification stayed open. The fixture now sends the offered times through the dry-run adapter. A legacy question still uses the unique send at its opening time. Six selected cases passed across the two files. The filter excluded 198 cases. The ranking cases used synthetic model responses.

All 47 calendar cases passed on the repeat. These included 45 invitation cases and both scheduling cases. The run covered explicit and silent confirmation, refusal of a stale venue, private cancellation, attendance, repeat consent and withholding teen calendar links. No case in either calendar file was skipped.

```sh
REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/calendar-{invite,scheduling}.integration.test.ts
REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers=1 --reporter=verbose packages/network/test/probe-offered-slots{,-2}.integration.test.ts -t 'both names and a separate refusal|outright decline still closes|stored legacy clarification|signed Friends venue ranks the local nyc|a truncated model response|none of those work records'
```

The local logs under `runs/network-review/checks/` are `delta-gap1.log`, `probe-consumers.log`, `probe-history-cal-{check,all}.log` and `probe-history-offered-{red,green}.log`.
