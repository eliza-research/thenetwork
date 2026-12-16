import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-padded-kind", () => {
  test("notify-queuesink-padded-kind", async () => {
    const rows: Array<Record<string, unknown>> = []; const sink = queueSink({ sql: {}, enqueue: async (_tx: unknown, items: Array<Record<string, unknown>>) => { rows.push(...items); } } as never); await sink.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: " proactive " as never, timeZone: "America/New_York", briefId: "b1" }); expect(rows[0]?.["kind"]).toBe("proactive");
    await sink.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(rows[1]?.["kind"]).toBe("proactive");
    await sink.enqueue({ idempotencyKey: "k2", channel: "sms" as const, to: "+15551234567", text: "hi", kind: " compliance " as never, timeZone: "America/New_York", briefId: "b1" }); expect(rows[2]?.["kind"]).toBe("proactive");
    await sink.enqueue({ idempotencyKey: "k3", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "reply" as never, timeZone: "America/New_York", briefId: "b1" }); expect(rows[3]?.["kind"]).toBe("proactive");
    await sink.enqueue({ idempotencyKey: "k4", channel: "sms" as const, to: "+15551234567", text: "hi", kind: " Transactional " as never, timeZone: "America/New_York", briefId: "b1" }); expect(rows[4]?.["kind"]).toBe("transactional");
  });
});
