import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-blank-text", () => {
  test("notify-queuesink-blank-text", async () => {
    { const seen: string[] = []; const sink = queueSink({ sql: null, enqueue: async (_tx: unknown, items: Array<{ text?: string }>) => { seen.push(items[0]?.text ?? ""); } }); expect(() => sink.enqueue({ idempotencyKey: "k", channel: "sms", to: "+15555550100", text: "   ", kind: "proactive", timeZone: "UTC", briefId: "b" })).toThrow(/message text/); expect(seen).toEqual([]); }
    { const seen2: string[] = []; const sink2 = queueSink({ sql: null, enqueue: async (_tx: unknown, items: Array<{ text?: string }>) => { seen2.push(items[0]?.text ?? ""); } }); await sink2.enqueue({ idempotencyKey: "k", channel: "sms", to: "+15555550100", text: "hi", kind: "proactive", timeZone: "UTC", briefId: "b" }); expect(seen2).toEqual(["hi"]); }
  });
});
