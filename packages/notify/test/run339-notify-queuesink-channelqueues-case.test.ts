import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-channelqueues-case", () => {
  test("notify-queuesink-channelqueues-case", async () => {
    let main = 0; let sms = 0; const sink = queueSink({ sql: null, enqueue: async () => { main++; } } as never, { channelQueues: { " SMS ": { sql: null, enqueue: async () => { sms++; } } } as never }); await sink.enqueue({ idempotencyKey: "k1", channel: "sms", to: "+12125550199", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "b1" }); expect(sms).toBe(1); expect(main).toBe(0);
    const plain = queueSink({ sql: null, enqueue: async () => { main++; } } as never); await plain.enqueue({ idempotencyKey: "k2", channel: "sms", to: "+12125550199", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "b1" }); expect(main).toBe(1);
    let sms2 = 0; const sink2 = queueSink({ sql: null, enqueue: async () => { main++; } } as never, { channelQueues: { sms: { sql: null, enqueue: async () => { sms2++; } } } as never, unavailableChannels: ["imessage"] }); await sink2.enqueue({ idempotencyKey: "k3", channel: "SMS", to: "+12125550199", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "b1" } as never); expect(sms2).toBe(1);
  });
});
