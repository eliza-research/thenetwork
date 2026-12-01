# Platform contact decisions in Marketing

On develop `129b47b5`, authenticated agent ticks and outreach queues accepted five fictional contacts after Platform recorded a STOP, an age floor of 16, a ban, a suppression, or an external prospect tombstone. Each tick called the loopback model. Each outreach row stayed queued. The same decisions also allowed the VIP dry-run and Apollo enrichment routes that used the contact's saved email.

On `a876e4f96`, the same decisions returned HTTP 403 across the four routes. The adult control completed a tick, queued outreach, and passed the VIP and Apollo dry-run checks. Adding STOP after that queue write blocked dispatch. An Apollo cache lookup by provider ID refused the previously available email after STOP and removed the cache row. The intake promotion test verified the fifth entry point, including the positive control. No outbound provider was enabled. This original run used identities with a saved Platform phone digest and a matching canonical email key.

All 69 selected tests passed across Marketing integration, bridge, social, and guard files. Root and Marketing TypeScript passed. All 284 generated artifacts matched. The change reuses the current rules and adds no generated code.

## Live model control

The authenticated local Marketing server used PostgreSQL 16 with a fixture login that had neither superuser nor BYPASSRLS. It ran in staging mode with delivery disabled. On `a876e4f96`, from 23:58:33 to 23:58:36 UTC, a single positive control made one Surplus `gpt-6-luna` request. The request used low reasoning, a 700-token limit, no retries or fallback, and a USD 0.005 cap. Usage was 287 input tokens, 21 output tokens, and USD 0.000010. The five refusal cases and the same adult input after STOP made zero model requests. No outreach rows were written, and the disposable databases and login were removed.

The live receipt SHA-256 is `d130d818dba4245d77d860ffff4c2f57f7fb1d120de87b6c845aa09c0e657a99`. Hosted checks and deployed staging verification remain open.

## December 1 follow-up

The original change still let an eligible duplicate hide another record's STOP when both held the same address. It only consulted the record with the canonical email key. The same authenticated HTTP fixtures returned 200 from VIP and Apollo whether the opaque-key record came before or after the eligible duplicate.

The updated Marketing store reads distinct saved Platform phone digests for the exact normalized email. A refusal on any linked phone blocks the address without publishing the reason. The lookup grants no consent and writes no identity link. If the phone checks allow contact, the existing email and contact-key checks still apply.

Both insertion orders now returned HTTP 403 for VIP and Apollo. Apollo spent zero credits, did not publish the cached person, and removed both stale fixture cache rows. The eligible adult control passed. All 69 selected Marketing integration, bridge, social, and guard tests and Marketing TypeScript passed. The fixture used real disposable PostgreSQL and left no test databases. Deployed staging and full hosted validation remain open.
