# @thenetwork/notify

One inbox serves the member's apps. Each surface can read only the items that its grant and the current app permit. The scheduler groups eligible updates for one person into one message. It keeps the update in the thread unless it can offer an authorized assistant for the items' app.

See the [delivery rules](../../spec/notificationDelivery.md), [dispatch rules](../../spec/notificationDispatch.md) and [inbox model](../../spec/models/notify_capital.md).

| Module | What it does |
|---|---|
| `store.ts` | The `NotifyStore` interface (inbox, deliveries, task tokens, surface signals) and `MemoryNotifyStore` |
| `pg-store.ts` | `PgNotifyStore` on Postgres with the shared Postgres client, schema in `db/schema.sql`. Import it directly: it is not exported from `index.ts`, so the connector's Workers build stays independent of the Node Postgres client |
| `scheduler.ts` | `Notifier`: due rules (requested at once, urgent after 5 min, normal after 4 h), quiet hours, a weekly cap of 2, a re-check before enqueue, `stillNeeded`, `readUpdates`, `redeemSubjects`, `shownSubjects`, `threadReply` and `sweep` (unanswered links become "ignored") |
| `surface.ts` | `resolveDelivery`: explicit choice, then score, then thread. Links unused twice fall back to the thread |
| `links.ts` | Fill-only assistant links (`chatgpt.com/?prompt=`, `claude.ai/new?q=`, `grok.com/?q=`), the `ntwrk.party/t/<token>` button page, and URL checks |
| `tokens.ts` | Task tokens `T-XXXXXX`. They are references, not credentials |
| `compose.ts` | Message text. Links never carry the item summary or an app brand |
| `wiring.ts` | Queue policy and standalone queue and thread adapters. The service uses its own transactional sink and signed thread handler. |

## Where it is wired

- **Service.** `packages/network/service/service.ts` builds `NetworkService.notify` with `PgNotifyStore` on the service database by default. `notify: false` turns it off.
  - **Pending updates.** The service calls `Notifier.add` for external event cancellations and external prospect conversions. The former expire at the event start. The latter expire after seven days.
  - **`delivered` hook.** After the adapter takes them (`runtime.ts` `RuntimeHost.delivered`), every member-facing Network send (probe, plan_probe, proposal, reminder, feedback_request, cancellation, scheduling) is recorded with `recordSent`. It is stored as already delivered, so nothing texts it again.
  - **Thread.** A member's open conversation, eligible handled reply or `updates` request can acknowledge a pending delivery. For signed messages the service uses the earlier of the receipt time and the current clock. It credits only deliveries sent by then. STOP, a saved-profile read and an assistant's `submit_profile` leave pending deliveries open.
  - **`notifyTick`.** The service reconciles the queue, scores expired delivery windows, dispatches due updates and reconciles new sends. It records and queues the digest in one transaction on the member's network. The platform consent ledger, the member's opt-out and the person cap apply.
- **MCP.** `packages/mcp` has the tool `get_updates` (scope `membership:read`, the grant's own app only, optional `update_token`). Its hooks `updates` and `assistantLinked` are wired in `serve.ts`. The assistant is identified by the client's redirect hosts (`assistantOf`). Consent marks the assistant active, and every revocation path marks it inactive.
- **Ticks.** The backend runs `svc.notifyTick()` alongside network ticks. The standalone service also schedules it. The store records each delivery ID once when replicas overlap.
- **Migrations.** `packages/db/migrate.ts` applies `db/schema.sql` as the repeatable `9002_notify_schema`, with grants to `network_service`.

- **Assistant chooser.** The Pages router serves `ntwrk.party/t/<token>` without scripts or an inbox lookup. The chosen assistant reads the update through its authenticated connector.
- **Preferences.** `notifyRecipient` reads a saved channel and explicit surface when available. A member with an active local agent can receive requested updates while proactive texts are suppressed.

## Consent and delivery

Planning and the second read remove items without active membership or current permission. A pause in the sending app or the item's app blocks proactive content. A requested update is still eligible. The service checks the selected set again at commit and before handing the message to the provider. The queue withholds a message if any original item loses eligibility or expires, or if the member has seen all of its items.

A proactive digest reserves a weekly slot while it waits for delivery. A parked message or an uncertain provider result keeps the reservation. A final refusal releases the slot at reconciliation. The inbox keeps the unseen update for a later read, subject to its usual access and expiry rules. The scheduler does not send it again automatically. Only a sent message can count as an ignored link.

Two consecutive ignored links remove an assistant from the delivery choices. Opening the inbox through that assistant clears the streak even when the inbox is empty. The historical ignore count remains. Reconnecting the assistant or reading the web inbox leaves the streak unchanged.

## Validation

The [store contract](test/store-contract.test.ts) covers memory and Postgres. [Queue tests](test/wiring.test.ts) exercise the outbound adapter. The service tests cover [pending updates](../network/test/notify-inbox.integration.test.ts) and [Network texts](../network/test/notify-recorded-text.integration.test.ts). The [end-to-end suite](../../tests/e2e/notify.e2e.test.ts) exercises the service routes.

## Device test

Run `node --import tsx --env-file-if-exists=.env scripts/link-test-page.ts` and follow `docs/runbook-deeplink-test.md`.
