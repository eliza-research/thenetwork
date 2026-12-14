import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-blank-recipient", () => {
  test("notify-queuesink-blank-recipient", async () => {
    const seen: unknown[] = [];
    const queue = { sql: null, enqueue: async (_tx: unknown, items: unknown[]) => { seen.push(...items); } };
    const sink = queueSink(queue as never);
    const base = { idempotencyKey: "ntf_1", channel: "sms", to: "+12125550147", text: "hi", kind: "proactive", timeZone: "America/New_York", briefId: "ntf_1" } as never;
    expect(() => sink.enqueue({ ...(base as object), to: "  " } as never)).toThrow(/recipient/);
    expect(() => sink.enqueue({ ...(base as object), text: "" } as never)).toThrow(/recipient/);
    await sink.enqueue(base); expect(seen).toHaveLength(1);
  });
});
