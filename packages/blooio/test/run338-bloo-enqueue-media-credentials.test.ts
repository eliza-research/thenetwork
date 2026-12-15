import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-enqueue-media-credentials", () => {
  test("bloo-enqueue-media-credentials", async () => {
    const mkQ = () => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never);
    await expect(mkQ().enqueue({} as never, [{ id: "m1", to: "+12125550102", kind: "reply", text: "hi", mediaUrls: ["https://user:pass@cdn.example/a.jpg"] } as never])).rejects.toThrow("attachments");
    await expect(mkQ().enqueue({} as never, [{ id: "m1", to: "+12125550102", kind: "reply", text: "hi", mediaUrls: ["https://?download=1"] } as never])).rejects.toThrow("attachments");
    const rows: unknown[] = []; const tx = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => { rows.push(values); return Promise.resolve([{ id: "m2" }]); }, { array: (v: unknown) => v }); await mkQ().enqueue(tx as never, [{ id: "m2", to: "+12125550102", kind: "reply", text: "hi", mediaUrls: ["https://cdn.example/a.jpg"] } as never]); expect(rows.length).toBeGreaterThan(0);
    await expect(mkQ().enqueue({} as never, [{ id: "m1", to: "+12125550102", kind: "reply", text: "hi", mediaUrls: ["https://cdn.example/a b.jpg"] } as never])).rejects.toThrow("attachments"); await expect(mkQ().enqueue({} as never, [{ id: "m1", to: "+12125550102", kind: "reply", text: "hi", mediaUrls: ["https://cdn.example/a\tb.jpg"] } as never])).rejects.toThrow("attachments");
  });
});
