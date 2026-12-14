import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-blank-key", () => {
  test("notify-queuesink-blank-key", async () => {
    let calls = 0; const sink = queueSink({ sql: null, enqueue: async () => { calls++; } } as never); expect(() => sink.enqueue({ idempotencyKey: "  ", channel: "sms", to: "+12125550199", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "b1" })).toThrow(/idempotency/); expect(calls).toBe(0);
    await sink.enqueue({ idempotencyKey: "k1", channel: "sms", to: "+12125550199", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "b1" }); expect(calls).toBe(1);
  });
});
