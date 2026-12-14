# Case and booking evidence

## Findings before changes

Q3. High. The runner in `scripts/live-test/cli.ts:537–596` gave a sibling case the first case’s result. Run the auth and health case before the hard-off case. The second can pass without making its required request. Likewise the LLM probe at `probes.ts:806` accepts a deterministic fallback and one nonempty extraction. A failed daily reset or an untested city could be called a success. Security and connector suites use their exit code even when a relevant assertion was skipped. Cases need evidence for the actual conditions in their title. Shared processes can still save cost. Previously recorded generic passes must not survive a new evidence requirement.

Q4. Medium. The booking story in `tests/qa/matching-lanes-stories.qa.test.ts:227` ends at `startProbing`. It can pass without either member accepting a time, either member receiving a booking, or a cancellation. Check those stages separately. Use both a replayable pair and the existing PostgreSQL provider fixture.

## Corrections and evidence

- Q3. Chat, extraction, judge caps, venue selection and each marketing case now run separately. The venue case requires a successful model response, a valid top-five choice, safe rationale and a repeat cache hit. The five extraction cases vary age, language, reply length, injection and location. Each must return the expected structured facts. The primary and fallback ledger check stays open when only one provider answers. An enabled or unreadable payout status now prevents the settlement probe.
- Shared subprocesses retain the raw evidence. Each case verifies its own file and assertion names. A missing assertion fails the case. With no dedicated evidence, the case stays open for a documented check. Results from superseded handlers still follow the existing case-specific review rules. Generic passes for a current handler must be rerun.
- Q4. The booking QA case verifies the first reply alone, both confirmations, a restart, cancellation and a replay. The Parks PostgreSQL case now checks the booking notifications and one cancellation to the other person.
- Local evidence in `runs/network-review/checks/` includes `member-q3-before.log` for the shared pass, `member-q3-middle.log` for the enabled settlement path, `member-q3-all2.log` for 89 passing integration checks and `member-q3-pg.log` for three named PostgreSQL budget fixtures. The loopback wire test returned a 503 on the primary, a valid fallback, empty extraction and an invalid venue response. The first case passed with two charged ledger rows. The latter two failed as required. Run `pnpm exec vitest run --project integration scripts/live-test/live-test.test.ts --maxWorkers=1`. The test does not establish real provider quality or a staging pass.
- The two QA checks in `member-q4.log` and the PostgreSQL service check in `member-q4-parks.log` passed. The files are `tests/qa/matching-lanes-stories.qa.test.ts` and `packages/network/test/service.test.ts`.
- Alternatives were a separate process per assertion or a single pass status for the whole suite. The former reruns costly setup. The latter lost the information that exposed these failures.

## Additional checks on case evidence

The follow-up run checked per-tool OAuth grants, outreach budget accounting, settlement denial and cases that combine several assertions. The settlement probe first failed to send the required task field. It now uses a unique synthetic task ID and the handler's decoder. The denial check requires `SLOP_CASH_DISABLED`. The local harness rejects a generic success. No transfer or external call was made.

The new grant matrix exercised all 16 connector tools. Its first run caught a missing app in a test input. The corrected seven focused checks passed in `member-q3-extras2.log`. The three PostgreSQL checks in `member-q3-pg.log` include the standing-intent daily limit. The connector output tests include disguised contact data, internal identifiers and machine timestamps. The event checks exercise restrictive listing text. These local results apply only to their named cases.

## Follow-up finding before changes

O7. High. The journey runner at `packages/sim/src/journeys/runner.ts:398,431,748` writes its own successful connector dialogue and reports 14 channels by counting catalogue entries. A work check in `channels.ts:2352` asserts the absence of a physical venue without observing a work introduction. A disabled connector and a missing email receipt could both pass. Exercise the real MCP handler and work opportunity. Check actual tool output, delivery and venue state. Count only observed channels and report the scope of draft checks separately.

## Observed journey results

The previous seed 42 report in `member-journ-before.log` claimed 14 channels. The revised report records four local channels and ten separate external draft policy checks. It makes no delivery claim for the drafts.

- `spec/connectorTools.md` and `spec/savedProfileJourney.md` own profile access. Both connector surfaces now run discovery, OAuth, profile submission, rejected contact input and an inbox read. A correct reply alone is insufficient. The app's local inbox must also show the expected person, assistant and read time. The report uses the returned text. The test exercises the server with local HTTP requests and an in-memory notification store. It does not test a hosted Claude or ChatGPT client.
- F57 and `spec/workIntroChannel.md` own work handoff. Two simulated adults reply through ConsentNetwork. The harness restarts and checks the resulting work channel, both proposal messages, the venue fields and event log. A warm email needs its own transport receipt. A video introduction needs a returned link in both messages. Both providers are deterministic local substitutes. The simulated review judge is also a stand-in.
- `pnpm exec vitest run --project integration packages/sim/test/observed-journeys.integration.test.ts --maxWorkers=1` passed 3 of 3 checks. An unavailable OpenAI connector with a failed work provider leaves two observed channels. A convincing response without an inbox read does not cover either connector. A missing booking, physical venue, backup venue or venue event fails the no-venue check. See `member-journ-test1.log`.
- `pnpm run sim --only journeys` passed 26 of 26 blocking gates. Each of seeds 42 and 43 observed four local channels and ten external drafts. Seed 42 replayed with digest `9de3de67473037ad`. No private or ranking leak was observed. The loaded host missed two tracked time targets. The first group took 9,765 ms against 3,000 ms. The second group peaked at 2,133 ms against 2,000 ms. These are local timings only. See `member-journ-sim2.log`.
- Counting all rendered examples would preserve the original false positives. Requiring real external messages would introduce irreversible sends and prevent offline replay. The current checks distinguish delivery to a local substitute from evaluation of an unsent draft.
