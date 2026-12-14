# Private contribution history and capital

The model index listed Part B of notify_capital as unexamined. The service began using the ledger for live levers in `603e1ab99`. Its earlier assumption that no production caller reads a balance is obsolete. The earlier admission change in `da8388d30` preserved accepted order. The revision history does not resolve rollback or concurrent caches.

## Findings

| ID | Priority | Before | Expected |
|---|---|---|---|
| C1 | High | Force the SQL insert of an adult join to fail, then admit the same ID at age 16. The in-memory ledger treats the minor as eligible twice, even though the adult row never committed. | The failed attempt has no effect. The retry uses the committed age. |
| C2 | High | Two running services share a database. The second misses a committed join. Erasure of an older join leaves the first service granting eligibility until restart. | Each unit sees prior committed app changes. Erasing an older event invalidates cached credit even if a later event survives. |
| C3 | High | Submit the age restriction at one millisecond before the latest event. The service discards it and retains adult eligibility. | Apply the restriction at the current ledger time. Do not grant retroactive credit. Preserve refusal of late credits. |
| C4 | High | The transaction queues lifecycle callbacks before commit for every proposed capital event, including rejected and duplicate events. Its first check treats missing age as eligible, though the webhook checks age again. The known-member lookup omits members who only produced a ledger event. | Publish once, after successful insertion and commit. Check current known adult membership. |
| C5 | High | The model's forgetVoucherTest deletes the invitee's own join when the voucher leaves. It makes a remaining member unknown. | Remove the voucher reference from another member's join and retain that member's eligibility. Discard other records that name the erased member. |
| C6 | High | A loopback signup POST contains the internal member identifier, including in the deduplication key. Later events use another identifier. The runtime looks for a proposal event that the recorder does not emit. The test finds no accepted invitation event. | Use one app-scoped pseudonym, opaque replay keys and an accepted proactive invitation. Exclude simulated delivery and system texts. |

The regression in `packages/network/test/capital-ledger.integration.test.ts` failed eight assertions before repair. It uses two service instances and one local database. No live sends occur.

## Design decision

The service owns the transaction. The ledger owns validation and credit decisions. The reader passed to the network remains valid across a replay. The service reads changes before a stored unit, stages admissible events inside the app transaction and publishes their effects only after the save succeeds. A normal read needs only the changes after its sequence cursor. Erasure invalidates that cursor.

Three independent sketches agreed on a private stage and a stable reader. The second supplied the app revision. The first supplied the app lock and insertion-only effects. The third identified the stale writer case. I selected the second with an incremental read to avoid reprocessing all prior credits on every join. A sequence alone cannot detect deleting an earlier event. Undoing ledger entries after an aborted write misses prior credit reversals. The runner pool had no other vendor for a cross-check.
