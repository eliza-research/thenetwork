# @thenetwork/notify

The single inbox and the notification scheduler follow sections 4 and 5 of the [entry flow design](https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/docs/research/2026-10-08-entry-flows.md).

**The flow:**
- Every event becomes one inbox item.
- Every surface reads the same inbox.
- Each person gets at most one message per send, across all apps.
- That message points at the surface the member actually uses.

| Module | What it does |
|---|---|
| `store.ts` | The `NotifyStore` interface (inbox, deliveries, task tokens, surface signals) and `MemoryNotifyStore` |
| `pg-store.ts` | `PgNotifyStore` on Postgres with the shared Postgres client, schema in `db/schema.sql`. Import it directly: it is not exported from `index.ts`, so the connector's Workers build stays independent of the Node Postgres client |
| `scheduler.ts` | `Notifier`: due rules (requested at once, urgent after 5 min, normal after 4 h), quiet hours, a weekly cap of 2, a re-check before enqueue, `stillNeeded`, `readUpdates`, `redeemSubjects`, `shownSubjects`, `threadReply` and `sweep` (unanswered links become "ignored") |
| `surface.ts` | `resolveDelivery`: explicit choice, then score, then thread. Links unused twice fall back to the thread |
| `links.ts` | Fill-only assistant links (`chatgpt.com/?prompt=`, `claude.ai/new?q=`, `grok.com/?q=`), the `ntwrk.party/t/<token>` button page, and URL checks |
| `tokens.ts` | Task tokens `T-XXXXXX`. They are references, not credentials |
| `compose.ts` | Message text. Links never carry the item summary or an app brand |
| `reference.ts` | Shared update reference format for the scheduler, connector and site router |

## Where it is wired

**Production:**
- **Service.** `packages/network/service/service.ts` builds `NetworkService.notify` with `PgNotifyStore` on the service database by default. `notify: false` turns it off.
  - **`delivered` hook.** After the adapter takes them (`runtime.ts` `RuntimeHost.delivered`), every member-facing Network send (probe, plan_probe, proposal, reminder, feedback_request, cancellation, scheduling) is recorded with `recordSent`. It is stored as already delivered, so nothing texts it again.
  - **Thread.** Every member text from the thread calls `threadReply`. An assistant's `submit_profile` does not, and neither does STOP.
  - **`notifyTick`.** Runs the outcome sweep, then `dispatch`. The inbox's own sends go out as a unit of work on the member's network (`runtime.system(..., type "notify")`), so the platform consent ledger, the member's opt-out and the person cap apply, as for every other send.
- **MCP.** `packages/mcp` has the tool `get_updates` (scope `membership:read`, the grant's own app only, optional `update_token`). Its hooks `updates` and `assistantLinked` are wired in `serve.ts`. The assistant is identified by the client's redirect hosts (`assistantOf`). Consent marks the assistant active, and every revocation path marks it inactive.
- **Ticks.** `deploy/backend/backend.ts` runs `svc.notifyTick()` once per round, after the networks. The standalone `serve.ts` does the same. Replicas may overlap safely: a delivery id is recorded once.
- **Migrations.** `packages/db/migrate.ts` applies `db/schema.sql` as the repeatable `9002_notify_schema`, with grants to `network_service`.

## Pending updates and delivery

The service adds pending items for external event cancellations and converted prospects. It calls `Notifier.add` in the same transaction that checks membership. The store returns `created` only for the first insert of a person, app, event type and subject.

The service's `notifySink` commits delivery and outbound work together. The queue checks that the person, items and any linked assistant grant still qualify. A member can read updates through the thread or an authorized connector.

The Pages router serves `ntwrk.party/t/<token>` as a script-free assistant chooser. Only the authenticated connector can read the selected update.

The [queue integration tests](test/wiring.test.ts) use a Postgres database. The [service journeys](../../tests/e2e/notify.e2e.test.ts) cover delivery, access, expiry and revocation.

## Device test

From the repository root, run `node --import tsx --env-file-if-exists=.env packages/notify/scripts/link-test-page.ts deeplink-test.html +12125550100`. Open the page on iPhone and Android. Check that each enabled link opens the intended app with the correct text and waits for the user to send it.
