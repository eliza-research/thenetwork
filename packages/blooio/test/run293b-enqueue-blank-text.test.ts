import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { OutboundQueue, recipientWindowHasher } from "../src/outbound-queue.ts";

export function makeQueue() {
  return new OutboundQueue({
    sql: {} as never,
    clock: new SimClock(Date.UTC(2026, 9, 9, 16)),
    provider: { kind: "sim", async send(req: { idempotencyKey: string }) { return { providerMessageId: `sim:${req.idempotencyKey}`, status: "sent" as const }; } } as never,
    line: "+12125550100",
    app: "friends",
    checks: { live: () => true },
    recipientWindowKey: recipientWindowHasher("synthetic-unit-secret"),
  });
}

describe("enqueue blank text", () => {
  test("refuses blank text with no media before writing", async () => {
    const q = makeQueue();
    const tx = { array: (xs: string[]) => xs } as never;
    await expect(q.enqueue(tx, [{ id: "m1", to: "+12125550101", kind: "transactional", text: "  " }])).rejects.toThrow(/must not be blank without media/);
    await expect(q.enqueue(tx, [{ id: "m2", to: "+12125550101", kind: "transactional", text: "", mediaUrls: [] }])).rejects.toThrow(/must not be blank without media/);
  });
});
