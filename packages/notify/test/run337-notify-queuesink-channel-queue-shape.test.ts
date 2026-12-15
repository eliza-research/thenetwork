import { describe, expect, test } from "vitest";
import { queueSink } from "../src/wiring.ts";

describe("notify-queuesink-channel-queue-shape", () => {
  test("notify-queuesink-channel-queue-shape", () => {
    const main = { sql: null, enqueue: async () => {} } as never; expect(() => queueSink(main, { channelQueues: { sms: { sql: null } } } as never)).toThrow(/channel queue/);
    expect(queueSink(main, { channelQueues: { sms: main } })).toBeDefined();
  });
});
