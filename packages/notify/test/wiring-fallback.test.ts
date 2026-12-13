import { describe, expect, test } from "vitest";
import { queuePolicy, queueSink, selectFallbackChannel } from "../src/wiring.ts";
describe("notify wiring fallback", () => {
  test("all-unavailable returns null and padded ntf ids still check", async () => {
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage", "sms", "rcs", "whatsapp", "telegram", "mcp"] })).toBeNull();
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"] })).toBe("sms");
    expect(selectFallbackChannel("sms", { available: ["sms"] })).toBe("sms");
    let enqueued = 0;
    const sink = queueSink({ sql: null, enqueue: async () => { enqueued++; } },
      { unavailableChannels: ["imessage", "sms", "rcs", "whatsapp", "telegram", "mcp"] });
    expect(() => sink.enqueue({ idempotencyKey: "k1", channel: "imessage", to: "+1", text: "hi", kind: "proactive", timeZone: "UTC", briefId: "b1" })).toThrow(/no usable channel/);
    expect(enqueued).toBe(0);
    const policy = queuePolicy({ stillNeeded: async () => false }, { now: () => 0 } as never);
    expect(await policy({ id: "  ntf_1  " }, false)).toEqual({ ok: false, reason: "notification_obsolete" });
  });
});
