import type { Driver, Options } from "../../gen/notificationDispatch.conformance.ts";
import type { DigestFlow, Event } from "../../gen/notificationDispatch.ts";
import { nodeJourney } from "./shared/nodeJourney.ts";

const receipts = {
  recordDigest: ["record-notification-digest"],
  enqueueDigest: ["enqueue-notification-digest"],
} as const satisfies Options["receipts"];

export const driver: Driver & AsyncDisposable = nodeJourney<Event, DigestFlow, null>("notificationDispatchWorker.ts", {
  observeReceipts: true,
});
export const options: Options = { keys: ["person-a", "person-b"], walks: 40, steps: 6, receipts };
