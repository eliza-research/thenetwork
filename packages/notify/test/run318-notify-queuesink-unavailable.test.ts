import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-unavailable", () => {
  test("notify-queuesink-unavailable", () => {
    const sent: unknown[] = []; const queue = { sql: {}, enqueue: async (_tx: unknown, items: unknown[]) => { sent.push(...items); } };
    const x = { idempotencyKey: "k", channel: "imessage", to: "+1", text: "hi", kind: "proactive", timeZone: "UTC", briefId: "b" } as never;
    expect(() => queueSink(queue as never, { unavailableChannels: ["imessage", "sms", "rcs", "whatsapp", "telegram", "mcp"] }).enqueue(x)).toThrow(/no available channel/);
    await queueSink(queue as never).enqueue(x); expect(sent).toHaveLength(1);
  });
});
