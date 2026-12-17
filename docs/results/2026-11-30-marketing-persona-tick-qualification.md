# LT-MKT-02 live Marketing persona qualification

On 2026-11-30 from 22:31:45 to 22:32:02 UTC, ten authenticated draft requests
ran through the local Marketing HTTP service and a disposable PostgreSQL 16
database. The server used the normal agent lifecycle, leak guard, and cost
bridge at `e6e1eb1af69c5a44ccb24c7002b508703a88a219`. Test code is at
`e81f99973a0a53c63b604e797bf026ab108eac23`. Every prompt addressed a fictional
adult. The database was dropped and its scratch cluster stopped after the run.

Surplus returned HTTP 200 and the model ID `gpt-6-luna` on all ten requests.
The returned drafts and the received request bodies had ten distinct SHA-256
hashes each. Marketing wrote ten successful trajectories. The Network ledger
wrote ten cost rows with the correct persona, app, usage, and reported cost.
The run used 6,695 input tokens and 1,320 output tokens for 377 µUSD
($0.000377). The outreach row count stayed unchanged.

| Persona | Channel | App | Input tokens | Output tokens | µUSD |
|---|---|---|---:|---:|---:|
| Chadwick | X | Love | 672 | 142 | 39 |
| Chadwick | LinkedIn | Love | 671 | 48 | 26 |
| Sloane | X | Love | 665 | 269 | 57 |
| Sloane | LinkedIn | Love | 664 | 154 | 41 |
| Career | X | Career | 665 | 163 | 42 |
| Career | LinkedIn | Career | 664 | 47 | 26 |
| Venn | X | Friendship | 704 | 55 | 28 |
| Venn | LinkedIn | Friendship | 703 | 177 | 45 |
| The Operator | X | The Network | 644 | 218 | 48 |
| The Operator | LinkedIn | The Network | 643 | 47 | 25 |

Manual review found no appearance ratings, cross-brand offers, or links in the
cold drafts. Disclosing that an app is part of The Network followed its
published playbook. Chadwick opened with dry dating humor on X, Career explained
work introductions and candidate costs, Venn suggested small platonic plans,
and The Operator described local introductions and salons. Sloane stayed
concise and adult-focused. Several LinkedIn drafts reused the same disclosure
pattern and started with an unprompted “Yes.” Chadwick and Sloane sounded
least distinct from each other on that channel. This was one draft per
persona and channel.

## Reproduction

Use a running disposable loopback PostgreSQL cluster and a file with a
single-line `SURPLUS_API_KEY` assignment. The test reads that assignment
directly. The runner creates and drops a database with a unique name.

```sh
LT_MKT_02_LIVE=1 LT_MKT_02_SURPLUS_ENV_FILE="$SURPLUS_ENV_FILE" \
OBSERVATORY_PG_PORT="$DISPOSABLE_PG_PORT" \
  node --import tsx scripts/live-test/cli.ts run --phase 3 --only LT-MKT-02 \
  --budget-usd 0.05 --max-requests 10 --state "$PRIVATE_RUN_DIR/state.json" \
  --log-dir "$PRIVATE_RUN_DIR/logs" --json
```

The runner requires a fresh passing Vitest report and ten reconciled
receipts. It records spend and request counts in the selected run state.
Each concurrent invocation uses its own state file.
If the test cannot report the actual charge, the runner keeps the reserved
allowance for uncertain attempts. A passing run stays pending until someone
reviews the ten private drafts named by `details.voiceDraftsPath` in its
case log. Record the voice and channel findings with
`mark-manual LT-MKT-02 --pass --notes` and the same `--state` file.

The test allowed only the canonical Surplus completions endpoint. It set low
reasoning effort, a 700-token completion limit and a 12,288-byte request
limit. Before each request it checked the reported spend plus a $0.005
reserve against $0.05. The provider reports the actual charge after it
responds. The test allowed one request per persona and channel, with
redirects, retries, and failover disabled at the test boundary. Surplus
received no explicit temperature setting. The test fails with a receipt that
lists missing evidence if a request or cost check fails. A missing-key
control recorded all ten cases as unexecuted and made zero requests.

The live test passed. The credential-free integration case and Marketing
TypeScript check also passed. The masked receipt contains request, prompt,
and draft hashes for each case, plus both database row IDs.

- Masked receipt SHA-256 `6d57b9598b797bf2d6da9e3fb459f7374400e1a5881b337d20eaabf10d9a1bd6`
- Live helper SHA-256 `f16be844aac6d81838d4f1e623de15139e6c0d96405c3b1c026e671202f7825d`
- Integration test SHA-256 `19a3b9bcfc0ef4c04ad7855fbe4248a68a2537d81c1ab9d6ec5216c30091e9ad`

## Phase 3 runner receipt

The canonical command ran the case again on November 30 with the same
serving source. It recorded ten qualified Surplus requests, ten Marketing
trajectories and ten Network cost rows. The run recorded 6,695 input tokens,
1,027 output tokens and 335 µUSD ($0.000335), with zero retry, fallback,
uncertain charge or new outreach row. PostgreSQL contained zero Marketing
test databases after cleanup.

The runner recorded `manual_pending`. Running against the same state
without credentials skipped the case and left the request count at ten.
The voice review recorded `manual_passed`. All ten drafts stayed in their
product lanes. Chadwick used dry dating humor and Sloane was concise.
Career described work introductions, Venn suggested small platonic public
plans, and The Operator described opt-in introductions and salons. Three
LinkedIn drafts used a formulaic opening.

- Runner revision `f1435be4929b8a2df50603aa28611e8d5d37d9f9`
- Masked runner receipt SHA-256 `07a60dd5b08127f25072cc8d730df21b4d4fd49936822fe0c81b887ea2ca1e14`
