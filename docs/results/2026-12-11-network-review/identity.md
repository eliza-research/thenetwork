# Identity, profile and member controls

I checked F1–F10, F20, F24–F26, F30 and F34 at `93ffccd09`. The references below give the original locations. I used the December 4 review for leads and inspected the current rules and service paths.

## First pass

| ID | Severity and evidence | Reproduction and acceptance |
|---|---|---|
| I1 | High. `spec/participationControls.md:42–48` checks only romance for adult eligibility. `packages/network/service/packs.ts:82–87` gives new teen members a work preference on Peon and the hub. `service/participation-controls.ts:142–148` checks age only for romance. | Join Peon at age 16, turn off work suggestions and request them again. Check preferences and the signed reply. The member must start without work suggestions and cannot enable them before adult eligibility. An adult can re-enable them. No work introduction to a minor was observed. |
| I2 | High. `packages/network/service/participation-controls.ts:34–55` turns rejected durations into unbounded pauses. | Ask for “pause for 0 days” or “take a break for 8 months”. The command is parsed as pause without a duration. Ask for a valid duration and preserve all current settings. |
| I3 | Medium. `spec/participationControls.md:20` describes whole hours. The service parses half hours, and `packages/network/test/pass3-journeys-coordination.test.ts:619–622` requires them. | Set 22:30–07:30. Preserve these endpoints and describe how the integer rule receives them. |
| I4 | Medium. `spec/product/stories.md:323–325` and `spec/travelPresence.md:71` omit the short date forms of the travel parser. `packages/network/test/travel-presence-cross-year.test.ts` requires month and year inference for bounded named-month ranges. | Compare “Dec 28 to Jan 3, 2027” with an explicit ISO window. State when the last date is included. Keep invalid ranges from writing and do not guess a month for an unbounded request. |

## Second pass

- I5. High. Lowering age from 30 to 16 disables adult domains. The app projection in `packages/network/service/service.ts:2921–2927` updates age but leaves work and romance preferences. The canonical snapshot in `snapshot.ts:593–602` also returns stale preferences if a projection fails. Check the cached dating pack before and after a failed write. Require both the next snapshot and the repaired member record to exclude adult preferences. Keep unrelated settings unchanged.
- I6. High. `packages/network/service/travel-presence.ts:91–101` adds one day to every written end date, including “until”. “From Dec 28 until Jan 3, 2027” records a stay until January 4. The equivalent ISO form leaves on January 3. The two forms must give identical local windows. Keep “through” inclusive.

## Checks and coverage

- F1–3 and F30. I traced invitation issuance, the seed route, credential delivery, enrollment attribution and public brand routing against `memberInvitation`, `expectedMemberInvitation`, `siteEnrollment` and the join model. See [M16](member.md#third-pass) for the connector failure and its loopback test.
- F4–7. I inspected profile reads, edits, suggestion review and reuse of approved facts in the service. I compared the read and write paths with the profile rules and member age authority. F8–10 covered request handling, standing intent reconciliation and the solo concierge. No new reproducible gap emerged from this inspection. I did not send provider requests or test an external client.
- F20. The signed control tests exposed both unwanted work settings and the unbounded pause. Before the changes, two tests failed. After correction, both passed. I then forced a database failure during a cross-app age correction and inspected a previously loaded dating pack. The pack already excluded the minor. The read projection and the repaired record both failed the adult preference checks. After correction all five selected tests passed, including the repeated statement and finite pause cases.
- F24–25. I checked `exportApp`, `deleteAll`, the phone change service and the browser change-number flow. This was a code and rule review apart from the browser example. F26 had one failing travel range out of six. Seven selected date and SMS parser cases passed after the change.
- F34. Reading a contribution history replays the event stream in order. The replay also applies reversals. I kept this order. A second cache would require invalidation and reversal checks. I found no measured latency regression to justify that change.

Run the two commands below with local Postgres on 54339. See the logs with prefixes `member-control` and `member-travel` under `runs/network-review/checks`. The service and tests are hand-written. The category and duration rules are generated from Quint. The test inputs are fixed. No model or statistical sampling was used.

```sh
REQUIRE_PG=1 pnpm exec vitest run --project integration packages/network/test/service-platform.test.ts packages/network/test/participation-controls.integration.test.ts -t 'repeated age statement|signed participation|weekday|a repeated web join|a texted pause with a duration' --maxWorkers=1
pnpm exec vitest run --project integration packages/network/test/travel-presence-cross-year.test.ts packages/network/test/pass3-journeys-coordination.test.ts -t 'travelPresenceCommand|human-friendly SMS' --maxWorkers=1
```

## Third pass

I7. Medium. The direct reply in `participation-controls.ts:147–157` still tells people to use whole hours after I3. The command accepts half hours. Ask to set a quiet window without AM or PM. The reply must give an accepted half-hour example. Sending that example must update the saved window.

The signed control case failed first on the whole-hour reply. It then passed with the half-hour example and the stored 22:30–08:00 window. Run the F20 command above with the `signed participation` filter. The results are in `member-quiet-before.log` and `member-quiet-after.log`.
