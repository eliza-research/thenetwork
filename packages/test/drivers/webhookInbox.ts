import type { Driver, Options } from "../../gen/webhookInbox.conformance.ts";
import type { Event, WebhookTurn } from "../../gen/webhookInbox.ts";
import { nodeJourney } from "./shared/nodeJourney.ts";

const receipts = {
  recordHandled: ["record-webhook-handled"],
  recordCompletion: ["record-webhook-completion"],
  recordFailure: ["record-webhook-failure"],
} as const satisfies Options["receipts"];

export const driver: Driver & AsyncDisposable = nodeJourney<Event, WebhookTurn, null>("webhookInboxWorker.ts", {
  observeReceipts: true,
});
export const options: Options = { keys: ["sender-a", "sender-b"], walks: 80, steps: 6, receipts };
