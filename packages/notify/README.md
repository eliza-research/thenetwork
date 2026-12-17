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
| `wiring.ts` | Adapters: `queueSink` and `queuePolicy` for the outbound queue, `threadHooks` for the text agent and the plugin |

## Where it is wired

**Production:**
- **Service.** `packages/network/service/service.ts` builds `NetworkService.notify` with `PgNotifyStore` on the service database by default. `notify: false` turns it off.
  - **`delivered` hook.** After the adapter takes them (`runtime.ts` `RuntimeHost.delivered`), every member-facing Network send (probe, plan_probe, proposal, reminder, feedback_request, cancellation, scheduling) is recorded with `recordSent`. It is stored as already delivered, so nothing texts it again.
  - **Thread.** Every member text from the thread calls `threadReply`. An assistant's `submit_profile` does not, and neither does STOP.
  - **`notifyTick`.** Runs the outcome sweep, then `dispatch`. The inbox's own sends go out as a unit of work on the member's network (`runtime.system(..., type "notify")`), so the platform consent ledger, the member's opt-out and the person cap apply, as for every other send.
- **MCP.** `packages/mcp` has the tool `get_updates` (scope `membership:read`, the grant's own app only, optional `update_token`). Its hooks `updates` and `assistantLinked` are wired in `serve.ts`. The assistant is identified by the client's redirect hosts (`assistantOf`). Consent marks the assistant active, and every revocation path marks it inactive.
- **Ticks.** `deploy/backend/backend.ts` runs `svc.notifyTick()` once per round, after the networks. The standalone `serve.ts` does the same. Replicas may overlap safely: a delivery id is recorded once.
- **Migrations.** `packages/db/migrate.ts` applies `db/schema.sql` as the repeatable `9002_notify_schema`, with grants to `network_service`.

**Prototypes and the plugin:**
- **Outbound queue** (`packages/blooio`, the Postgres queue). Use `queueSink(queue)` and `checks.recipient: queuePolicy(notifier, clock, existing)`, with the queue's clock. A queued digest is suppressed if its item set changes or any item expires. `test/wiring.test.ts` runs them on a database of its own.
- **`packages/plugin-network`.** Set `NetworkStore.readUpdates = threadHooks(notifier, now).readUpdates` to register `GET_UPDATES`.

**Validation:** the notifier's unit and end-to-end tests were deleted on 2026-10-08 (simulations only; in git history at 16cde70). `test/wiring.test.ts` (integration) runs the Notifier with the Postgres outbound queue.

## Not yet

- **Producers that don't already text.** Today every update is texted by the Network itself and only recorded here. Moving a member to "updates by link in my assistant" means having the engine add the item to the inbox instead of texting it, then letting `dispatch` choose the surface.
- **Member settings.** There is no setting for a preferred surface yet ("send my updates to Claude"). `Recipient.prefs.explicit` is ready for one.
- **Button page.** The Pages router serves `ntwrk.party/t/<token>` as a script-free assistant chooser. The page uses the reference from the URL without looking up an inbox. The chosen assistant reads the update through its authenticated connector.

## Device test

From the repository root, run `node --import tsx --env-file-if-exists=.env packages/notify/scripts/link-test-page.ts deeplink-test.html +12125550100`. Open the page on iPhone and Android. Check that each enabled link opens the intended app with the correct text and waits for the user to send it.
