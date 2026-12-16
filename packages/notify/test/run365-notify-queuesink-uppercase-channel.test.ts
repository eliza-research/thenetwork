import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-uppercase-channel", () => {
  test("notify-queuesink-uppercase-channel", async () => {
    const rows: Array<Record<string, unknown>> = []; const sink = queueSink({ sql: {}, enqueue: async (_tx: unknown, items: Array<Record<string, unknown>>) => { rows.push(...items); } } as never); await sink.enqueue({ idempotencyKey: "k1", channel: "SMS" as never, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(rows[0]?.["channel"]).toBe("sms");
    await sink.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(rows[1]?.["channel"]).toBe("sms");
    const fallbackRows: Array<Record<string, unknown>> = []; const fallbackSink = queueSink({ sql: {}, enqueue: async (_tx: unknown, items: Array<Record<string, unknown>>) => { fallbackRows.push(...items); } } as never, { unavailableChannels: ["sms"] }); await fallbackSink.enqueue({ idempotencyKey: "k2", channel: "SMS" as never, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(fallbackRows[0]?.["channel"]).toBe("imessage");
    const smsRows: Array<Record<string, unknown>> = []; const routedSink = queueSink({ sql: {}, enqueue: async () => {} } as never, { channelQueues: { sms: { sql: {}, enqueue: async (_tx: unknown, items: Array<Record<string, unknown>>) => { smsRows.push(...items); } } } as never }); await routedSink.enqueue({ idempotencyKey: "k3", channel: "SMS" as never, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(smsRows[0]?.["channel"]).toBe("sms");
  });
});
