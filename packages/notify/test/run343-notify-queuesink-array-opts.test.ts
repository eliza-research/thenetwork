import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-array-opts", () => {
  test("notify-queuesink-array-opts", () => {
    { const queue = { sql: {}, enqueue: async () => {} } as never; expect(() => queueSink(queue, ["sms"] as never)).toThrow(/options must be an object/); }
    { const queue = { sql: {}, enqueue: async () => {} } as never; expect(typeof queueSink(queue).enqueue).toBe("function"); }
    { const queue = { sql: {}, enqueue: async () => {} } as never; expect(() => queueSink(queue, "unavailable=sms" as never)).toThrow(/options must be an object/); }
  });
});
