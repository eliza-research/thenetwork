# Marketing cache isolation

LT-MKT-05 used authenticated local Marketing HTTP, disposable PostgreSQL 16 and a loopback model response fixture. The normal Surplus client sent two requests with the same prompt for two fictional adult contacts. Each returned a different draft and a fixture cost. Same-contact repeats returned their own draft with zero tokens and cost. The preview also stayed separate from the provider-backed result.

The Marketing trajectory and Network cost records accounted for both fresh drafts. The four deterministic routes for STOP, applicant screening, script checks and VIP classification returned their decisions with zero model requests. No outreach or hosted model request occurred.

The earlier Phase 1 runner recorded `passed` by reusing the LT-MKT-01 health result against a Marketing server with no database bridge. The old state recorded zero model requests. The dedicated Phase 3 case reopens that receipt and runs the named test against local PostgreSQL.

```sh
node --import tsx scripts/live-test/cli.ts run --phase 3 --only LT-MKT-05 --json
```

Use `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR` for the owned loopback cluster. In the composed revision `d7ef7f7fd`, the actual runner recorded LT-MKT-05 as `manual_pending`. All 29 runner tests passed. The live Surplus verification and the recorded staging review remain open.
