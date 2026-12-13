import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { OutboundQueue, recipientWindowHasher } from "../src/outbound-queue.ts";

describe("enqueue blank fields", () => {
  test("refuses a blank id and a blank recipient before writing", async () => {
    const q = new OutboundQueue({
      sql: {} as never,
      clock: new SimClock(Date.UTC(2026, 9, 9, 16)),
      provider: { kind: "sim", async send(req: { idempotencyKey: string }) { return { providerMessageId: `sim:${req.idempotencyKey}`, status: "sent" as const }; } } as never,
      line: "+12125550100",
      app: "friends",
      checks: { live: () => true },
      recipientWindowKey: recipientWindowHasher("synthetic-unit-secret"),
    });
    const tx = { array: (xs: string[]) => xs } as never;
    await expect(q.enqueue(tx, [{ id: " ", to: "+12125550101", kind: "transactional", text: "hi" }])).rejects.toThrow(/must not be blank/);
    await expect(q.enqueue(tx, [{ id: "m1", to: "  ", kind: "transactional", text: "hi" }])).rejects.toThrow(/must not be blank/);
  });
});
