import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-collected-receipt-nonfinite-at", () => {
  test("bloo-collected-receipt-nonfinite-at", async () => {
    const mkQ = () => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never);
    let calls = 0; const tx = Object.assign(async () => { calls++; return []; }, { array: (v: unknown) => v });
    await expect(mkQ().collectedReceipt(tx as never, ["m1"], "accepted", NaN)).rejects.toThrow("finite"); expect(calls).toBe(0);
    await expect(mkQ().collectedReceipt(tx as never, [], "accepted", 1000)).resolves.toBeUndefined();
    await expect(mkQ().collectedReceipt(tx as never, [], "accepted", NaN)).resolves.toBeUndefined(); await expect(mkQ().collectedReceipt(tx as never, ["m1"], "accepted", Infinity)).rejects.toThrow("finite");
  });
});
