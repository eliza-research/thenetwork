import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-missing-channel", () => {
  test("notify-queuesink-missing-channel", async () => {
    let calls = 0; const sink = queueSink({ sql: null, enqueue: async () => { calls++; } } as never); expect(() => sink.enqueue({ idempotencyKey: "k1", channel: undefined, to: "+12125550100", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "k1" } as never)).toThrow(/needs a channel/); expect(calls).toBe(0);
    await sink.enqueue({ idempotencyKey: "k2", channel: "sms", to: "+12125550100", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "k2" }); expect(calls).toBe(1);
  });
});
