import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-opts-null", () => {
  test("notify-queuesink-opts-null", async () => {
    const seen: string[] = []; const sink = queueSink({ sql: null, enqueue: async (_tx: unknown, items: Array<{ channel?: string }>) => { seen.push(items[0]!.channel!); } } as never, null as never); await sink.enqueue({ idempotencyKey: "k1", channel: "sms", to: "+12125550100", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "k1" }); expect(seen).toEqual(["sms"]);
    const sink2 = queueSink({ sql: null, enqueue: async () => {} } as never); await sink2.enqueue({ idempotencyKey: "k2", channel: "sms", to: "+12125550100", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "k2" });
  });
});
