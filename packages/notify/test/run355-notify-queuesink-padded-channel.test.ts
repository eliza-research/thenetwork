import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-padded-channel", () => {
  test("notify-queuesink-padded-channel", async () => {
    { const seen: unknown[] = []; const queue = { sql: {}, enqueue: async (_tx: unknown, items: Array<{ channel?: string }>) => { seen.push(items[0]?.channel); } }; const sink = queueSink(queue as never); await sink.enqueue({ idempotencyKey: "ntf_abc", channel: " SMS " as never, to: "+15555550100", text: "hi", kind: "proactive", timeZone: "UTC", briefId: "ntf_abc" }); expect(seen).toEqual(["sms"]); }
    { expect(typeof queueSink).toBe("function"); }
  });
});
