# Marketing budget and fallback runner

Issue [#854](https://github.com/eliza-research/thenetwork/issues/854), case LT-MKT-06. Base revision `5115292521ef`. The runner is hand-written and uses the existing integration tests from [#1033](https://github.com/eliza-research/thenetwork/pull/1033).

Run before and after on Node 26.13.0. The two loopback provider responses in the original run were synthetic. The CLI reported `passed` with 122 tokens and two requests even though the configured cap was 100. The generic receipt covered disclosure, minor refusal, and cache isolation. It contained no cap or fallback result.

From the repository root, point `OBSERVATORY_PG_PORT` at a disposable loopback PostgreSQL server and run the same case.

```sh
node --import tsx scripts/live-test/cli.ts run --only LT-MKT-06 --json
```

The repaired run `lt-e8a8130f` passed three named cases through authenticated HTTP and PostgreSQL 16.15. The cap fixtures checked 403 for token and cost limits, zero requests for blocked ticks, a shared day budget across two servers, and UTC rollover. The fallback fixture recorded synthetic Surplus 429 and OpenAI 200, two attempts, a persisted fallback chain and 19 synthetic microdollars. Opting out skipped the second endpoint. The run recorded zero live requests and $0 actual spend. Repeating the command with the same checkpoint executed zero cases. PostgreSQL contained zero remaining fixture databases.

All 46 Marketing integration tests and 24 live-runner tests passed. The Marketing suite also verified configured agent fallback from a synthetic rate limit and persisted its provider chain. The runner blocked when loopback PostgreSQL was unavailable, even with a remote database URL present. Workspace TypeScript and all 286 generated artifact comparisons passed.

The case remains `manual_pending`. The staged evidence must show the isolated deployment rejecting a tick under the 100-token cap before provider dispatch, and one controlled Surplus 429 reaching a real OpenAI completion for `gpt-6-luna`. Record the staged revision, cap response, redacted provider and trajectory receipts, and cap restoration before marking the case complete.
