import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-unavailable-string", () => {
  test("notify-queuesink-unavailable-string", async () => {
    { const seen: string[] = []; const sink = queueSink({ sql: null, enqueue: async (_tx: unknown, items: Array<{ channel?: string }>) => { seen.push(items[0]?.channel ?? ""); } }, { unavailableChannels: "sms" as never }); await sink.enqueue({ idempotencyKey: "k", channel: "sms", to: "+15555550100", text: "hi", kind: "proactive", timeZone: "UTC", briefId: "b" }); expect(seen).toEqual(["imessage"]); }
    { const seen2: string[] = []; const sink2 = queueSink({ sql: null, enqueue: async (_tx: unknown, items: Array<{ channel?: string }>) => { seen2.push(items[0]?.channel ?? ""); } }); await sink2.enqueue({ idempotencyKey: "k", channel: "sms", to: "+15555550100", text: "hi", kind: "proactive", timeZone: "UTC", briefId: "b" }); expect(seen2).toEqual(["sms"]); }
  });
});
