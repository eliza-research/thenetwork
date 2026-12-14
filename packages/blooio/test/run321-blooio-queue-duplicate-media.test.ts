import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("blooio-queue-duplicate-media", () => {
  test("blooio-queue-duplicate-media", () => {
    const rows: Record<string, unknown>[] = [];
    const tx = Object.assign((...args: unknown[]) => { if (!Array.isArray(args[0])) return args[0]; rows.push(args[1] as Record<string, unknown>); return Promise.resolve([{ id: "x" }]); }, { array: (v: unknown) => v });
    const q = new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: { kind: "sim", send: async () => ({ providerMessageId: "m", status: "queued" }) }, line: "+12125550101", app: "a", checks: { live: () => true }, recipientWindowKey: () => "k" } as never);
    await q.enqueue(tx as never, [{ id: "x", to: "+12125550101", kind: "reply", text: "hi", mediaUrls: ["https://x.example/a.jpg", "https://x.example/a.jpg"] }]);
    expect(rows[0]?.media_urls).toEqual(["https://x.example/a.jpg"]);
  });
});
