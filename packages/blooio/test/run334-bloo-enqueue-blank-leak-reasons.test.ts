import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-enqueue-blank-leak-reasons", () => {
  test("bloo-enqueue-blank-leak-reasons", async () => {
    const rows: Record<string, unknown>[] = []; const tx = Object.assign(async (_s: unknown, ...vals: unknown[]) => { rows.push(vals.find(v => !!v && typeof v === "object" && "status" in (v as object)) as Record<string, unknown>); return [{ id: "x" }]; }, { array: (x: unknown) => x });
    const queue = new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: { kind: "sim", send: async () => ({ providerMessageId: "x", status: "sent" }) }, line: "+12125550101", app: "test", checks: { live: () => true }, recipientWindowKey: () => "k" } as never);
    await queue.enqueue(tx as never, [{ id: "m1", to: "+12125550101", kind: "reply", text: "hi", leakReasons: ["", "  "] }]); expect(rows[0]!.status).toBe("pending"); expect(rows[0]!.note).toBeNull();
    await queue.enqueue(tx as never, [{ id: "m2", to: "+12125550101", kind: "reply", text: "hi", leakReasons: [" phone "] }]); expect(rows[1]!.status).toBe("parked_leak_review"); expect(rows[1]!.note).toBe("leak: phone");
  });
});
