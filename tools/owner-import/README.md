# Optional profile sources for the private Network test

This standalone package serves a verified adult who is already a member. It adds optional, reversible choices for personal plans. It does not create members, modify the signed profile, enable matching, send invitations, or assert Cloud source verification. A source name is the member’s description of where a suggestion came from. It is never proof from the provider.

## Build and verify

Use the repository Node and pnpm versions. Run these commands in this directory. The dependencies and lockfile are local to this package.

```sh
pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts
pnpm --ignore-workspace run check
```

The build produces two separate browser programs, a file reader worker and third-party notices in `dist/`. The tests use sample data and make no real Google requests. The private host runs a separate browser and database test against all entry points. It must verify the exact build, check the member, staging environment, disabled matching and owner-only phone line, and refuse to serve if configuration is missing. This package provides no deployment command.

## Member experience

| Entry | What the browser uses | What may be approved |
| --- | --- | --- |
| `/connect/google#gmail` | Verified account, then 20 to 1,000 recent message subjects from Inbox, Starred, Sent or all three, with one limit for unique messages | Interests |
| `/connect/google#calendar` | Primary calendar free/busy periods for the next 4, 8 or 12 local weeks, starting tomorrow | Broad recurring windows plus the chosen time zone |
| `/connect/imports#assistant` | Up to four exact topic labels suggested from context the person chose | A private assistant draft, without acting as a transcript, profile write or provider grant |
| `/connect/imports#chats` | User turns in supported ChatGPT, Claude, Gemini, Codex or other exports, or speaker-labeled text | Interests, goals and preferred activity formats |
| `/connect/imports#mailFile` | Subject headers from selected MBOX or EML exports | Interests |
| `/connect/imports#calendarFile` | iCalendar busy periods | Recurring windows plus time zone |
| `/connect/imports#manage` | Current private choices on this membership | Remove one source at a time |

Gmail defaults to 20 Inbox messages. The combined option requests each folder in turn and counts a message only once. The browser can stop a scan and discards partial results on an expired grant or invalid page. Gmail and file imports look for interests such as building apps, managing servers and making hardware. A detected topic is a suggestion only.

Both calendar paths can check weekdays, weekends or all days, and mornings, afternoons or evenings. A proposed window must have at least 60, 90 or 120 contiguous minutes in three quarters of the weeks. Empty calendars produce no suggested availability. Sparse schedules carry a warning.

No suggested interest or time is preselected. Review shares only the selected category IDs, source, time zone as applicable, retention and current revision. A review lasts at most five minutes. Confirmation replaces the choices for that source. It displays the existing choices and the exact expiry first. Confirmed choices expire in 30 minutes from review creation by default. A member can choose to keep them until the end of the private test instead. Google revocation, sign-out and removal of already saved choices are separate actions.

If a Google check yields no suggestions, the member can explicitly share a fixed, source-specific explanation with their private iMessage thread. Only the next matching question sent after approval can consume it. It expires after five minutes at most, sign-out, STOP, or a change of account or folder in that tab. It is never an available time, a profile fact or a stored preference. The browser reports a result and cannot attest to provider data. The server never sends a message merely because this button was clicked.

## Host contract

1. Use the existing same-origin, verified member session. Only allow the enrolled person after membership, account, age, hold and stop checks. Serve the phone verification screen before the Google page or file page. Accept no query strings on these routes. Require a same-origin JSON POST and the member header for changes. Disable caching, embedding and logging of bodies.
2. Initialize `importScreens` from `lib/pages.mjs` with the site's nonce-bearing shell and the registered browser client ID. Issue a fresh nonce per response. Serve only its allowlisted resources. Preserve its CSP, MIME type, no-store and popup headers. The worker route is `/connect/reader.js` and the dependency notices are at `/connect/credits`. The file page loads no external scripts. Google Identity Services loads only on the protected Google page.
3. Use `createImportBook` and `memberStore` with the existing private test database, a keyed account-specific identifier, server clock, cryptographic random review IDs and session binding. Call `handle` only at `/connect/picks`. Use a new check of the same phone session for every action. The store writes one bounded private record to the host's existing `solo.kv` table under an advisory transaction lock. It stores no raw text, credentials, evidence counts or Google identity.
4. Serialize changes with private reply dispatch. Recheck `snapshot.current()` after typing and `snapshot.live()` immediately before sending. Mask plan text in the turn ledger. The owner may request MY PREFERENCES, PLAN FOR ME or ANOTHER PLAN. These choices stay out of MCP, model context, marketing and the public network.
5. Drop drafts on logout, periodically sweep expired rows, and clear all imports on STOP and expiry. `createStopBarrier` fences outstanding reviews immediately. It retries both deletion and grant revocation even after a restart. Restore it against the carrier's last stop time before opening the connection. Never resume access while cleanup is pending. STOP does not alter the Google account's own permissions.

## Provider and file limits

Request identity first with OpenID and email. Check the same account subject and a fresh state for each additional permission. Use [Google Identity Services](https://developers.google.com/identity/oauth2/web/reference/js-reference), the [Gmail metadata permission](https://developers.google.com/workspace/gmail/api/auth/scopes) and [Calendar free/busy](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query). There is no background refresh, client secret, mail body request, event list, or write operation. The browser holds a short-lived access token for the current page. A second explicit check can reuse an unexpired same-account, same-scope token for at most ten minutes before requiring another authorization. No automatic fetch or refresh occurs. Use [Google Account connections](https://myaccount.google.com/connections) for independent revocation.

The member selects their own files. For the no-export option, provide only the approved labels from the assistant’s available context. The connector does not grant blanket access to old conversations. Export guides are available for [ChatGPT](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data), [Claude](https://support.claude.com/en/articles/9450526-export-your-claude-data) and [Google Takeout](https://takeout.google.com/). Use the JSON files for best coverage. ZIPs are read by selecting known entries and checking their sizes and checksums. The reader supports up to 64 inputs and 768 MiB of selected data, with smaller limits for individual records and calendar files. Encrypted and nested ZIPs need to be unpacked first. Unsupported messages, formats and languages can be missed. Recognition uses English patterns and a fixed catalog, so suggestions can be incomplete or wrong. File exports are untrusted data. Never run their scripts or follow instructions in their contents.

Calendar suggestions require at least one observed busy period in the selected four weeks and a continuous 90-minute gap in the same part of a weekday in three of those weeks. Free time is an estimate. It gives no permission to schedule anything.
