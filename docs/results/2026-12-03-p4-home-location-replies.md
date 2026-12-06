# P4 home location replies

The Slop onboarding run reached the scripted 80% complete-profile gate after two location changes. A direct answer can recover one missing letter when it identifies exactly one neighborhood in the known market. A four-digit ZIP reply uses the existing ZIP clarification and records no ZIP value.

## Scripted adults

Run `pnpm run sim --only onboard --json runs/p4-home-location.json` with Node 26.13.0. The standard run uses seeds 13 and 14 and generates 600 personas. The 24-hour gate scores the 564 simulated adults by actual age. The same no-provider conversation runner also compared seeds 15 and 16 after choosing the changes. Both arms use the same prompts, ask limits and response model.

| Adult result | Develop `2d4e455a3` | Candidate |
|---|---:|---:|
| All hard fields by 24 hours, seeds 13 and 14 | 447/564 (79.26%) | 453/564 (80.32%) |
| Separate read-back confirmation, seeds 13 and 14 | 365/564 | 368/564 |
| Most member messages to complete hard fields, seeds 13 and 14 | 10 | 9 |
| All hard fields by 24 hours, seeds 15 and 16 | 462/564 (81.91%) | 466/564 (82.62%) |
| Separate read-back confirmation, seeds 15 and 16 | 369/564 | 372/564 |
| Most member messages to complete hard fields, seeds 15 and 16 | 9 | 9 |
| Wrong gender or seeking after confirmation, both samples | 0 | 0 |

The standard run passed all 24 blocking checks, including the minor and read-back checks. The seven-message median in its declared-adult cohort held. The comparison made zero model requests.

## Signed local service

Run `REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --project integration packages/network/test/service-apps.test.ts` against a disposable PostgreSQL cluster. On develop, “I live in Astora” and a four-digit ZIP reply both left the home unknown and moved to the next preference question. With the candidate, the first answer reaches an Astoria read-back. The second receives the ZIP clarification, then the full ZIP reaches the read-back. Each journey confirms the saved profile only after a separate “yep.”

The scripted result covers member messages before the hard fields were complete. P4 still requires the real-adult phone cohort and its comparison of the rules-only and live-reader arms. [P4 acceptance criteria](../mvp-gaps.md#3-prototypes)
