import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-padded-channelqueue", () => {
  test("notify-queuesink-padded-channelqueue", async () => {
    const main: string[] = []; const alt: string[] = []; const mk = (seen: string[]) => ({ sql: {}, enqueue: async (_tx: unknown, items: Array<Record<string, unknown>>) => { seen.push(String(items[0]?.["channel"])); } }); const sink = queueSink(mk(main) as never, { channelQueues: { " sms ": mk(alt) } as never }); await sink.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(alt).toEqual(["sms"]); expect(main).toEqual([]);
    const sink2 = queueSink(mk(main) as never, { channelQueues: { sms: mk(alt) } as never }); await sink2.enqueue({ idempotencyKey: "k1", channel: "sms" as const, to: "+15551234567", text: "hi", kind: "proactive" as const, timeZone: "America/New_York", briefId: "b1" }); expect(alt).toEqual(["sms", "sms"]);
  });
});
