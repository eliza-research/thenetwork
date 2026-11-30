# Marketing cache isolation

LT-MKT-05 used authenticated local Marketing HTTP, disposable PostgreSQL 16 and a loopback model response fixture. The normal Surplus client sent two requests with the same prompt for two fictional adult contacts. Each returned a different draft and a fixture cost. Same-contact repeats returned their own draft with zero tokens and cost. The preview also stayed separate from the provider-backed result.

The Marketing trajectory and Network cost records accounted for both fresh drafts. The four deterministic routes for STOP, applicant screening, script checks and VIP classification returned their decisions with zero model requests. No outreach or hosted model request occurred.

The earlier Phase 1 runner recorded `passed` by reusing the LT-MKT-01 health result against a Marketing server with no database bridge. The old state recorded zero model requests. The dedicated Phase 3 case reopens that receipt and runs the named test against local PostgreSQL.

```sh
node --import tsx scripts/live-test/cli.ts run --phase 3 --only LT-MKT-05 --json
```

Use `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR` for the owned loopback cluster. In the composed revision `d7ef7f7fd`, the actual runner recorded LT-MKT-05 as `manual_pending`. All 29 runner tests passed.

## Live Surplus receipt

On November 30 at 23:26 UTC, an isolated local Marketing server composed the cache and serving changes from `8d82be32e` and `2e2d3dc2d`. The tested tree was `786fbff7143f18169ab9202b54bffde4c9bfb890`. The test used a new PostgreSQL 16 database, two fictional adult contacts, the email channel and one identical prompt. The normal serving route was `/api/agents/:id/tick`. The delivery, device and paid outreach adapters stayed off.

| Check | Observed result |
| --- | --- |
| Two cold requests | Surplus returned HTTP 200 and `gpt-6-luna` twice. Both provider request bodies had the same SHA-256. The contact scopes missed independently and returned two distinct drafts. |
| Same-contact repeats | Each repeat returned its own draft with zero tokens, zero cost and no provider request. A preview for each contact made no provider request. |
| Deterministic routes | STOP, applicant screening, script checks and VIP classification returned their expected decisions. All four used zero tokens and cost. |
| Database settlement | Two billed Marketing trajectories and two Network cost rows matched the provider receipts. Surplus reported 656 input tokens and 46 output tokens for 22 µUSD ($0.000022). There were zero outreach rows added. |

The test allowed two requests to the canonical Surplus endpoint, with low reasoning effort and at most 700 completion tokens per request. It reserved $0.005 per admissible request against a $0.01 allowance. Retries and fallback were disabled. The fixture control used the same driver and passed before the live run. Both test databases were removed.

Masked live receipt SHA-256 `f772caef9268c4246bd56060a280ca57d73775c68825603dee302b73b5d694e7`. The deployed staging receipt and hosted validation remain open.
