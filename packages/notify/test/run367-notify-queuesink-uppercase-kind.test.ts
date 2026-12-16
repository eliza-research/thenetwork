import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-uppercase-kind", () => {
  test("notify-queuesink-uppercase-kind", async () => {
    const rows: Array<Record<string, unknown>> = []; const sink = queueSink({ sql: {}, enqueue: async (_tx: unknown, items: Array<Record<string, unknown>>) => { rows.push(...items); } } as never); await sink.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "PROACTIVE" as never, timeZone: "America/New_York", briefId: "b1" }); expect(rows[0]?.["kind"]).toBe("proactive");
    await sink.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(rows[1]?.["kind"]).toBe("proactive");
  });
});
