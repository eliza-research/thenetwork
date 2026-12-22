import type { Driver, Options } from "../../gen/opsAlertDispatch.conformance.ts";
import type { AlertDispatch, Event } from "../../gen/opsAlertDispatch.ts";
import { nodeJourney } from "./shared/nodeJourney.ts";

const receipts = {
  prepareDispatch: ["prepare-ops-alert-dispatch"],
  recordDelivery: ["record-ops-alert-delivery"],
} as const satisfies Options["receipts"];

export const driver: Driver & AsyncDisposable = nodeJourney<Event, AlertDispatch, null>("opsAlertDispatchWorker.ts", {
  observeReceipts: true,
});
export const options: Options = { keys: ["round-a", "round-b"], walks: 12, steps: 6, receipts };
