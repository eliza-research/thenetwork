import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-enqueue-duplicate-media", () => {
  test("bloo-enqueue-duplicate-media", async () => {
    const q = new OutboundQueue({ app: "app", line: "line1", now: 0 } as never);
    let row: Record<string, unknown> | undefined;
    const tx = Object.assign((strings: TemplateStringsArray, ...vals: unknown[]) => { row = vals[0] as Record<string, unknown>; return Promise.resolve([]); }, { array: (v: unknown) => v, json: (v: unknown) => v });
    await q.enqueue(tx as never, [{ id: "m1", to: "+13125550101", kind: "text", text: "hi", mediaUrls: ["https://x.test/a.jpg", "https://x.test/a.jpg", "https://x.test/b.jpg"] }] as never);
    expect(row?.media_urls).toEqual(["https://x.test/a.jpg", "https://x.test/b.jpg"]);
  });
});
