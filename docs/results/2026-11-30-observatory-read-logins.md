# Observatory app read logins

The LT-OBS-10 local check used the real Observatory HTTP server on develop `129b47b5` with a disposable PostgreSQL 16 cluster. The fixture configured a distinct read login for ntwrk, Slop, Friends and Peon. Each app had one synthetic member. An authorized console request read that app's exact member through its configured login.

PostgreSQL reported each of the four named console connection pools under its expected login. The login was a member of the app's `network_observatory_<app>` role and had neither superuser nor `BYPASSRLS`. A separate read-only session with each login confirmed `default_transaction_read_only=on`, `transaction_read_only=on`, no SELECT privilege on any raw channel identity column, and only that app's row in an unfiltered member query.

A second console instance used the Peon login in its Slop setting. Its `/api/state?app=slop` response reported the missing `network_observatory_slop` grant and contained no members. The earlier test also confirmed that a failed login check reads nothing until it can make the check again.

Run the checks with a disposable loopback PostgreSQL cluster configured through `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR`.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache \
  --project integration --maxWorkers=1 apps/observatory/test/real-login-check.test.ts \
  packages/platform/test/db.test.ts apps/observatory/test/real-fixes.test.ts
```

All 26 tests passed. The canonical Phase 1 runner also passed all five named login and isolation checks on disposable PostgreSQL with zero provider requests.

```sh
node --import tsx scripts/live-test/cli.ts run --phase 1 --only LT-OBS-10
```

The checkpoint stays `manual_pending` until the operator records the deployed four-app readback. An older generic receipt cannot complete the case. Repeat the deployed check against the Phase 5 release build before go-live. Keep database credentials out of both receipts.
