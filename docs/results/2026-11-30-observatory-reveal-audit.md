# Observatory reveal audit during a database outage

On develop `129b47b5`, a safety operator opened a synthetic member detail and timeline under a valid 15-minute reveal. PostgreSQL then removed insert permission from only the Observatory's audit login. A new reveal returned 503. Repeat detail and timeline reads still returned 200 because the 60-second deduplication reused their previous audit rows. The timeline still contained the synthetic private text.

The Observatory now writes a fresh audit row for each revealed detail or timeline response. Redacted repeat reads keep the existing deduplication. An audit failure returns 503 before a revealed response can publish. An active reveal can serve again after the audit database recovers, subject to the existing role and expiry checks.

The signed-in test uses the real Observatory HTTP routes, disposable PostgreSQL, and a separate role for `PgAudit`. The only test data is a seed-1 synthetic world. The failure injection changes only audit-table insert permission. The test also checks the minimum reason, the exact grant duration, the revealed staff-access rows, recovery, and redaction at the grant deadline. It records no actual member data and makes no model calls.

All 52 selected staff and real-console tests passed. Workspace type checking passed, all 284 generated artifacts matched, and Dafny proved all 15 obligations in the member-view module. The local specification check also requires the owner to review the new rule.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --project integration --maxWorkers=1 \
  apps/observatory/test/staff.test.ts \
  apps/observatory/test/staff-apps.test.ts \
  apps/observatory/test/real-console.test.ts
pnpm run spec:check-generated
```

The routing, audit test, and specification prose are hand-written. The fresh-audit admission predicate is generated from [the member-view rule](../../spec/consoleMemberView.md#revealed-details-require-a-fresh-audit-write). LT-OBS-08 still needs staged acceptance.
