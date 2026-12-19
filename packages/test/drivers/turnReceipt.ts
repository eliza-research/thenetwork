import type { Driver, Options } from "../../gen/turnReceipt.conformance.ts";
import type { Event, TurnReceipt } from "../../gen/turnReceipt.ts";
import { nodeJourney } from "./shared/nodeJourney.ts";

const receipts = {
  recordReceipt: ["persist-turn-receipt"],
} as const satisfies Options["receipts"];

export const driver: Driver & AsyncDisposable = nodeJourney<Event, TurnReceipt, null>("turnReceiptMachineWorker.ts", {
  observeReceipts: true,
});
export const options: Options = { keys: ["receipt-a", "receipt-b"], walks: 24, steps: 8, receipts };
