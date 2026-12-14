import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-queue-shape", () => {
  test("notify-queuesink-queue-shape", async () => {
    expect(() => queueSink({} as never)).toThrow(/enqueue/); expect(() => queueSink({ sql: 1, enqueue: async () => {} }, { channelQueues: { sms: {} as never } })).toThrow(/sms/);
    const sent: unknown[] = []; const sink = queueSink({ sql: 1, enqueue: async (_tx: unknown, items: unknown[]) => { sent.push(...items); } }); await sink.enqueue({ idempotencyKey: "ntf_1", channel: "sms", to: "+15555550100", text: "hi", kind: "proactive", timeZone: "UTC", briefId: "ntf_1" }); expect(sent.length).toBe(1);
  });
});
