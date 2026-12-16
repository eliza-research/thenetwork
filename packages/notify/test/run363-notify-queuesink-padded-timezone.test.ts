import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-padded-timezone", () => {
  test("notify-queuesink-padded-timezone", async () => {
    const rows: Array<Record<string, unknown>> = []; const sink = queueSink({ sql: {}, enqueue: async (_tx: unknown, items: Array<Record<string, unknown>>) => { rows.push(...items); } } as never); await sink.enqueue({ ...{ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }, timeZone: " America/New_York " }); expect(rows[0]?.["timeZone"]).toBe("America/New_York");
    await sink.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(rows[1]?.["timeZone"]).toBe("America/New_York");
  });
});
