# Member entry, signup and one-step pages

I compared F37–F47 and F58 with the executable rules, the browser components and the local service at `93ffccd09`.
The member prototypes use simulated replies and fictional people. The production check used the local service and a disposable Postgres database.
No real text, grant, invitation, address or photo left the computer.

## First pass

The references give the original lines. High impact in the prototype means the prototype teaches an incorrect action or outcome.
Only M1 was reproduced on a built public site.

| ID | Severity and cause | Reproduction and acceptance |
|---|---|---|
| M1 | High. `packages/ui/src/components/LanesPageView.tsx:126–129,209–216` disables adult lanes but still renders them. Its component story asserts the same defect. | Join Friends at age 16. Open the real `/lanes`. Work and Dating appear disabled. F58 requires only Friends. Save a teen-safe tag and reload. It must persist. The editor must hide adult controls throughout. |
| M2 | High. `prototype/join.html:411–439,1392–1408` loses birthday eligibility and selected lanes on the path to Manage your lanes. | Join at age 16 and select Friends. The next screen enables dating, work modes and local exchange. Preserve the approved choices and filter by age. Keep any disabled signup controls separate from the management screen. |
| M3 | High. `prototype/auth.html:316,569,590–593` checks the wrong invitation property and confuses two signup paths. | On ntwrk.party, submit without an invitation. On Friends, finish signup during authorization. Both announce success with no further approval. Require the invitation when needed. Return ordinary signup to consent. Only a signup on a prior grant can finish without another Allow. |
| M4 | High. `prototype/auth.html:542–546,555–589,616–620` discards the lowest recorded age and retains form values across apps. | Submit an under-13 birthday, then an adult birthday. Signup succeeds. Change apps with text consent checked. The next app inherits consent. Keep the numeric refusal with the simulated number and clear the form at a new request. |
| M5 | High. `prototype/join.html:399–404,1163–1170,1610–1613,1825–1827` treats unknown views as private photo pages and lets a brand override a route. | Open `#view=bogus&brand=peon`. See an invitation to view a photo. Restrict photo steps to Slop, home help to the hub and browser join to Peon. Unknown routes must never open photos. |
| M6 | High. `prototype/join.html:797–805,836–866,1473–1500` shares the address field between a draft and a reveal. | Enter an address and press Back, then Show. The unsaved draft appears. A newline also passes validation. Show only a saved value, clear it after removal and match the server character rules. |
| M7 | Medium. `prototype/join.html:1509–1546` validates only the file dialog and leaves an old selection after failure. | Pick two 4 MiB images, add a sample and upload. It claims three saves. Keep the 8 MiB sum across all actions. A failed selection must never upload the previous files. |
| M8 | High. `prototype/auth.html:216–224,259,500–517` and `prototype/join.html:1283–1318,1456–1469` reuse stale verification fields. | Auth accepts a 13-digit number. Cloud names the client before consent. Changing a number retains a typed code. Resend on Peon skips the fresh check. Clear credentials when restarting and require the simulated check before sending. |
| M9 | Medium. `prototype/join.html:1413–1432,1659–1662` omits held, removed and expired-session save responses. | Try to reach these outcomes by saving from the editor. Only manual screen selection works. Drive all eight responses from Save, including session renewal. |
| M10 | Medium. `spec/product/stories.md:435–453,604–624`, `sites/README.md` and `packages/mcp/README.md` give obsolete guidance. | Compare brand exceptions, teen restrictions and signup tools with `brandIdentity`, `connectorTools`, `mcpSignupDraft` and `oauthBrowserAuthorization`. List all four draft hosts and explain the direct finish link and fallback. |
| M11 | Medium. `tests/qa/prototypes.qa.test.ts:307–320,378–420` checks generated values and page length. | The two journeys pass without pressing any action. Exercise the actual form, refusal, consent, editor and privacy behavior. |
| M12 | Medium. `prototype/join.html:600,1318,1748–1750,1825` and `prototype/auth.html:369` misroute actions. | A profile survives a simulated session end. An agent link ignores the first name. Text terms open the general terms. Clear stale state and route each action to its intended destination. |

## Method

Keep each form in its existing page. Derive eligibility from the verified fixture and reuse the production lane picker.
An extra confirmation wizard would ask for consent twice. A single editable form across brands would reuse another app's data.
The local browser tests use fixed synthetic inputs and no language model. Recordings and screenshots are under `runs/network-review/{before,after}/member`.

## Second pass

- M13. High. Finishing signup on an existing grant uses a second HTML file. A teen who follows Manage your lanes reaches the default adult example. Use a fixed teen scenario for that link and for the consent list. Keep phone, name, birthday, consent and individual choices out of links and storage. Verify both paths on a new page.
- M14. Medium. The upload demo always requires a fresh checkbox. It has no way to exercise prior consent or recover from a temporary server refusal. Add explicit sample results. Preserve valid files on retry and count only accepted files. Test rejection, correction and retry.
- M15. Medium. Sign in again after a lane save returns `SaveSignedOut`. The rejected changes return as if loaded from the server. Retain a saved snapshot and restore it on reauthentication. Another account must start with fresh choices.

## Checks after repair

- `pnpm --filter @thenetwork/ui run test:browser -t 'LanesPageView|Lanes Page View'` failed 1 of 12 selected stories before M1. All 12 passed after it.
- Chromium 158.0.8127.18 opened the built Friends site over loopback. A synthetic 16-year-old joined and selected Hiking. Before the repair the editor showed two disabled adult lanes. After it showed one enabled Friends lane. Hiking survived both reloads. Production evidence is in `production.json`, `site-lanes.png` and `site-lanes.webm`.
- `REQUIRE_BROWSER_AGENTS=1 pnpm exec vitest run --project qa tests/qa/prototypes.qa.test.ts -t 'prototype/(auth|join)'` failed both journeys before the first patch. Both passed after it. Both also passed after extending the flows to cover all seven one-step screens, a lower-age retry, signup on a prior grant, authenticated session loss, and photo upload retry.
- Chromium repeated 13 prototype inputs per run. See `prototype.json`, `prototype.webm` and the PNG files. The report and interactive HTML are hand-written. The inputs are fixed, with no random sampling or model calls. These checks exercise local pages. Live Cloud and carrier delivery remain outside this run.
- Studio has opaque origins. The separate authorization and lanes examples use a fixed `friends-only` or `member` example and eligible brand defaults. They do not transfer personal data or custom choices. The same-page Peon flow and the built site preserve actual selections.

## Third pass

- M16. High. `packages/network/src/invitation.ts:123–137` issues Peon member invitations at `/join#invite=`. `packages/mcp/src/handler.ts:181–187` only accepts links at `/SKILL.md#invite=`. Submit an issued Peon link through the connector. The link must redeem exactly once for the new member. A different app's link must leave the membership and token unchanged.
- M17. Medium. `prototype/auth.html:628` accepts any non-empty invitation, including a link for another app. Test with an invalid link, then a valid synthetic one. Check the token and host shape without storing any live secret or simulating a database lookup.
- M18. Medium. The skip link in `prototype/join.html` overwrites the view fragment. Following the link and reloading can take the member to a different screen. A private invitation fragment also stays in the address bar. Require keyboard focus on main content, preserve the view and remove the invitation.
- M19. High. Connector `app_info`, signup and `check_status` promise a friendship exception on the Peon and Slop apps. The apps permit a member to enable the separate Friends lane. Only Friends and the Network Friend lane offer matches for teens. `sites/skills`, `spec/agentSignup.md` and `packages/mcp/src/apps.ts` also say an automatic check approves every teen introduction. A held introduction can instead receive staff approval. Verify each brand's age guidance, avoid sibling domains on isolated signup surfaces and require approval before contact.
- M20. Medium. On the Peon prototype, a repeated or malformed invitation is ignored after address cleanup. The production hook in `packages/ui/src/hooks/useJoin.ts:145–153,309–315` answers `JoinInvalidInvitation` before the service call. Open a URL with two invitation values, verify the phone and complete the form. Expect a blocked result and a clean URL. Only the validity result is necessary for this simulation.

## Third pass checks

The tests use Chromium 158.0.8127.18 and synthetic users. A fixed local Postgres and loopback HTTP fixture minted real one-use tokens. Neither client secrets nor real people are needed. The connector test passed on Network and failed on Peon before the change. It passed on both after the shared platform formatter replaced the hard-coded URL. These checks covered invalid links, refusal without account creation, attribution and grant activation. The HTML demo checks the token format but has no store of valid invitations.

The local signup page and both prototypes are recorded in `runs/network-review/{before,after}/member`. See `signup-notices.webm`, `site-peon-signup.png`, `prototype-wrong-invite.png`, `prototype-join-skip.png` and `peon-invites.webm`. The first run accepted a link from a different app, retained an invitation fragment, and lost keyboard focus. All three checks reversed on the second run. The skills come from `sites/skills`. I rebuilt the seven plugin snapshots and increased the local versions as described in `plugins/README.md`. The snapshot check and 17 targeted tests of age guidance, plugin text and site structure passed. No plugin was published or exercised with a live assistant.

```sh
REQUIRE_PG=1 pnpm exec vitest run --project e2e tests/e2e/connector-signup.e2e.test.ts -t "a member's invitation link" --maxWorkers=1
pnpm exec vitest run --project integration packages/mcp/test/mcp.test.ts packages/mcp/test/oauth-pages.integration.test.ts sites/test/sites.test.ts -t 'under 18|teen friendship|never mentions sibling|ages on every page|aged 13 to 17|plugin packages|OpenAI' --maxWorkers=1
node --import tsx plugins/build.ts --check
```

The final browser pass repeated short, duplicate and correctly formatted Peon invitations. Before the last patch all three joined. Afterwards the first two stopped at the blocked screen. The valid example completed and all three addresses were clean. Both member QA journeys passed again with the duplicate invitation case.

## Follow-up on minimum age and the new confirmation requirement

**Signup instructions.** The earlier signup skills, connector birthday help, shared lane note and two friendship apps' legal pages described the birthday range and review. They omitted the new requirement for a current age pass on the app making the introduction. The built site test failed on this omission in `member-age-notice-red.log`. The two revised skills tell the assistant that a birthday is insufficient and that proof or documents must stay outside chat and tools. The birthday hint, lane note and legal notices explain the check. The two plugin builds passed snapshot comparison. The Claude plugin and marketplace passed strict validation. The sites and signup checks passed 103 tests. All three connector browser cases passed with a dry-run local service and PostgreSQL, including an invalid date, missing consent, refused under-13 enrollment and invitation validation. No live assistant or provider was used.

**Under-13 lane controls.** A new negative check entered 2014-06-15 at 2026-12-11. All three lane checkboxes were enabled in the authorization form, profile component and two prototypes. The authorization prototype offered the same controls again after the server refusal and after entering a later adult claim. This could suggest eligibility that the server correctly denies. Preserve submission for authoritative age enforcement and the numeric floor. Hide all domain choices and submit no selected domains for an underage birthday. A verified refusal must still suppress lanes on subsequent attempts. At the 13th birthday, only friendship may be selected. Keep the server's time zone and lower-age rule.

**Reproduction and controls.** The first check listed all three lanes in each of six views. After the fix the list was empty in all six. The views were the real connector form, the rendered Peon profile, the authorization prototype on entry, on refusal and on a later adult claim, and the join prototype. `member-age-minimum-red.log` also caught the broken 13th birthday cutoff and the stored refusal that offered lanes to the same verified number. The fix keeps the age check in the platform. The form uses its existing yes or no answer. The browser hides the controls before sending the birthday. It does not send any selected domains below the minimum. The Peon test exercises both sides of the 13th birthday and finishes enrollment with an adult birthday. The connector test checks the actual form data and the numeric floor in PostgreSQL.

The first browser repeat found another problem. An impossible future birthday counted as a negative age. The form then silently removed the selected Friends lane. Correcting the birthday and joining saved no lanes. The correction keeps the selection for a future date and leaves refusal to the server. The regression also checks that a later invalid birthday cannot show lanes for a number with an existing refusal. An unrelated hard-coded skill check expected Peon 1.5.1 after the published source moved to 1.5.2. The corrected expectation passed. The Peon browser case passed in `member-minimum-browser.log`. All three connector cases passed on the repeat in `member-minimum-connector2.log`.

**Existing teen record.** The connector signup hook sent one yes or no answer to the form. With age 15 already recorded on a verified number, the browser offered friendship, dating and business on open and after entry of an adult birthday. See `member-existing-before.log`. The platform still saved age 15. The form must keep adult lanes disabled on open, after a validation error and after a later adult entry. Do not transfer a birthday or the age to the browser. Keep the existing refusal and signup draft decisions.

The hook now returns the existing permission and a separate restriction for the verified phone. The browser can enforce the restriction without the date. The same Playwright run now reports only friendship on open and after entry of the adult birthday. The test of the actual signup page also checks the consent error response. All 95 connector, authorization and draft integration tests passed with PostgreSQL enabled. See `member-existing-{red,green,after}.log` and `runs/network-review/{before,after}/member/existing-teen.{png,webm}`.

The local PostgreSQL server was recovering during one browser setup. No test ran in that attempt. All three connector browser cases passed on the repeat against the recovered server. See `member-existing-browser2.log` and `runs/network-review/after/member/connector-recheck/`.

**Mobile entry.** Chromium 158.0.8127.18 checked the four built sites at 390 × 844. The old CSS broke “and” across lines on Friends and “follow” on Slop and Peon. After the change, all four sites kept each word and the skill URL together. The Copy button passed the complete prompt unchanged to the local clipboard fixture. Page width stayed 390 pixels. Friends, Slop and Peon used the previous built assets. The earlier hub view used its markup with the previous shared runtime and CSS because the hub build had already replaced its old output. The after views used the new distributions. Both friendship brands also rendered the age condition in Terms and Privacy.

The runs use synthetic names and dates. `runs/network-review/{before,after}/member` holds the screenshots and the recordings `age-pass-notices.webm`, `minimum.webm` and `landing-prompt-copy.webm`. See `runs/network-review/checks/member-age-prompts.log` for the recorded line breaks. The first 103 site checks are in `member-age-sites-after.log`, the first three browser checks in `member-age-connector-after.log`, the six paired views in `member-age-minimum-{before,after}.log` and the future-date regression in `member-minimum-browser.log`.

```sh
node --import tsx plugins/build.ts --check
claude plugin validate --strict plugins/claude
claude plugin validate --strict plugins
pnpm run sites:build
pnpm exec vitest run --maxWorkers=1 --project integration sites/test/sites.test.ts sites/test/signup-model.test.ts
pnpm exec vitest run --maxWorkers=1 --project integration packages/mcp/test/oauth.test.ts packages/mcp/test/signup-draft-prefill.test.ts packages/mcp/test/mcp-pass3-hardening.test.ts
PLAYWRIGHT_MODULE="$PWD/packages/ui/node_modules/playwright/index.mjs" REQUIRE_PG=1 pnpm exec vitest run --maxWorkers=1 --project e2e tests/e2e/browser-connector-signup.e2e.test.ts tests/e2e/browser-cloud-join.e2e.test.ts
```

## Partial lane saves and retry

**M21.** The [lane editor](../../../prototype/join.html) showed “Saved.” after a simulated partial response but lost every change at sign-in. The [page contract](../../../spec/lanesPage.md) accepts the unblocked changes and the [real hook](../../../packages/ui/src/hooks/useLanesPage.ts) reloads the resulting domains. To reproduce, open the Peon member example. Clear Work, check Friends and Dating, add one tag and choose Local exchange. Set `SavePartialBlocked`, save and sign in again with the same number. The editor first showed both new choices and a generic error. After sign-in, it showed Work alone and dropped the tag and exchange selection. An allowed change must survive sign-in while the editor identifies the rejected lane.

**M22.** Two adjacent save outcomes also diverged. A full refusal left the rejected boxes checked. A temporary network error kept refusing every retry until the tester changed the preset. A full refusal must restore the prior selection. A temporary error must retain a draft for the next attempt.

**Repair and evidence.** The prototype's partial-response example refuses new Work and Dating selections. This choice belongs to the synthetic fixture. The real API chooses the blocked domains from the member's current eligibility. The prototype restores the prior work modes when Work is refused. It applies the remaining domain changes and eligible profile choices together. If every proposed lane change is refused it gives no saved confirmation. Each simulated error applies to one request, as in the photo upload retry.

Chromium 158.0.8127.18 repeated the Peon example at 412 × 915. After sign-in, Friends, Hiking and Local exchange remained selected. Dating stayed off and the message named Dating. Full refusal restored the saved choices. An unreachable response preserved the draft, then the retry saved and the changes survived sign-in. A separate Friends control refused both new adult domains without reporting a save. A simulated failure retained the Hiring draft for retry and sign-in. The [desktop browser journey](../../../tests/qa/prototypes.qa.test.ts) also failed before and passed after the fix. The gallery includes both runs in `runs/network-review/{before,after}/member/` with `lanes-save.webm`, `lanes-save.json` and `lanes-*.png`. The recorded runs had no page errors or horizontal overflow. They did not contact an external service.

```sh
REQUIRE_BROWSER_AGENTS=1 pnpm exec vitest run --project qa tests/qa/prototypes.qa.test.ts --maxWorkers=1 -t 'prototype/join'
```
