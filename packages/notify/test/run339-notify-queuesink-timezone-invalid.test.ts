import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-timezone-invalid", () => {
  test("notify-queuesink-timezone-invalid", async () => {
    let calls = 0; const sink = queueSink({ sql: null, enqueue: async () => { calls++; } } as never); const base = { idempotencyKey: "k1", channel: "sms", to: "+12125550199", text: "hi", kind: "proactive", briefId: "b1" } as never; expect(() => sink.enqueue({ ...base, timeZone: "Not/AZone" })).toThrow(/timeZone/); expect(calls).toBe(0);
    await sink.enqueue({ ...base, timeZone: "America/New_York" }); expect(calls).toBe(1);
    expect(() => sink.enqueue({ ...base, timeZone: undefined })).toThrow(/timeZone/); expect(() => sink.enqueue({ ...base, timeZone: "  " })).toThrow(/timeZone/); expect(calls).toBe(1);
  });
});
