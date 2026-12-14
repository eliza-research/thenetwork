import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-collected-duplicate-id", () => {
  test("bloo-queue-collected-duplicate-id", async () => {
    let calls = 0; const tx = Object.assign(async () => { calls++; return []; }, { array: (v: unknown) => v }); const q = new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "app", checks: {}, recipientWindowKey: () => "k" } as never); const item = { id: "r1", memberId: "m1", to: "+12125550102", kind: "reply" as const, text: "hi" }; await expect(q.recordCollected(tx as never, [item, { ...item, text: "different" }])).rejects.toThrow(/unique/); expect(calls).toBe(0);
    await q.recordCollected(tx as never, [item]); expect(calls).toBe(1);
  });
});
