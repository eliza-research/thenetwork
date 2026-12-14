import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("blooio-queue-enqueue-empty-content", () => {
  test("blooio-queue-enqueue-empty-content", async () => {
    const q = new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never); await expect(q.enqueue({} as never, [{ id: "m1", to: "+12125550101", kind: "reply", text: "   " } as never])).rejects.toThrow("text or mediaUrls required");
    const rows: unknown[] = []; const tx = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => { rows.push(values); return Promise.resolve([{ id: "m2" }]); }, { array: (v: unknown) => v }); const q2 = new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never); await q2.enqueue(tx as never, [{ id: "m2", to: "+12125550101", kind: "reply", text: "", mediaUrls: ["https://example.com/a.jpg"] } as never]); expect(rows.length).toBeGreaterThan(0);
  });
});
