import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-padded-idempotency-key", () => {
  test("notify-queuesink-padded-idempotency-key", async () => {
    const rows: Array<Record<string, unknown>> = []; const sink = queueSink({ sql: {}, enqueue: async (_tx: unknown, items: Array<Record<string, unknown>>) => { rows.push(...items); } } as never); await sink.enqueue({ ...{ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }, idempotencyKey: " k1 " }); expect(rows[0]?.["id"]).toBe("k1");
    await sink.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(rows[1]?.["id"]).toBe("k1");
  });
});
