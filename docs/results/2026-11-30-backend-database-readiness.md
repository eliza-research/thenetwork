# Backend database readiness

LT-DEPLOY-03 now has a database outage and recovery receipt from the actual backend process on develop `129b47b5`. The fixture started the backend with its staging boot policy, synthetic settings and a restricted login on disposable loopback PostgreSQL 16. It did not call external services.

| Fixture state | HTTP status | Response |
| --- | --- | --- |
| Restricted login available | `200` | `{"ok":true,"build":"boot-test","env":"staging"}` |
| Restricted login paused and its health session closed | `503` | `{"ok":false,"status":"database","build":"boot-test"}` |
| Same login restored | `200` | `{"ok":true,"build":"boot-test","env":"staging"}` |

Every response carried `x-network-build: boot-test`. The same process served all three responses. The fixture located its health connection by the deployed pool's application name and verified that PostgreSQL closed it. The owner connection stayed available to restore the login. The test then completed the existing signed host checks and graceful shutdown.

Run both backend suites against a disposable loopback PostgreSQL cluster. Set `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR` to the owned cluster and disarm provider credentials.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache \
  --project integration --maxWorkers=1 deploy/backend/backend.test.ts \
  deploy/backend/backend-timing-config.integration.test.ts
```

All 54 tests passed. The adjacent timing suite also verifies `503 tick_late` and recovery through the real PostgreSQL tick store. The run left no fixture database or login. The authorized staging fault and recovery walkthrough remains pending.
