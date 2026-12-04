import type { Driver, Options } from "../../gen/turnReceiptJourney.conformance.ts";
import type { Event, ReceiptJourney, ReceiptJourneyResult } from "../../gen/turnReceiptJourney.ts";
import { nodeJourney } from "./shared/nodeJourney.ts";

const receipts = {
  reportDelivery: ["report-turn-delivery"],
} as const satisfies Options["receipts"];

export const driver: Driver & AsyncDisposable = nodeJourney<Event, ReceiptJourney, ReceiptJourneyResult[]>("turnReceiptWorker.ts", {
  observeReceipts: true,
});
export const options: Options = { keys: ["reply-a", "reply-b"], walks: 8, steps: 10, receipts };
