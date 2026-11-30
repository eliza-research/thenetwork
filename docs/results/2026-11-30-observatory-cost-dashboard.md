# Observatory cost dashboard evidence

The Phase 1 runner for LT-OBS-06 passed two named checks using the cost ledger and dashboard code merged in #1019. It recorded `manual_pending` with zero provider requests and zero spend.

- The real Observatory HTTP route read a disposable PostgreSQL ledger. It counted one synthetic OTP attempt, two priced LLM attempts, a 25% prompt cache hit rate, one fallback and one regrow. The latency values were 200 ms average, 200 ms p50, 290 ms p95 and 300 ms maximum.
- The React cost panel rendered the OTP and LLM amounts and quantities from a local fixture response. At 80% it showed the accessible Warning mark. At 100% it showed the Alert mark.

Run the named checks with a disposable loopback PostgreSQL cluster configured through `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR`.

```sh
node --import tsx scripts/live-test/cli.ts run --phase 1 --only LT-OBS-06
```

Sign-off requires a passing local receipt and separate operator notes from the staged staff session. Record the app, build, timestamp, redacted cost API result and rendered dashboard from existing approved staged LLM and OTP ledger rows. Older generic LLM roundtrip results do not complete the case.
