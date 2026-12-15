import { describe, expect, test } from "vitest";
import { threadHooks } from "../src/wiring.ts";

describe("notify-threadhooks-notifier-methods", () => {
  test("notify-threadhooks-notifier-methods", () => {
    { expect(() => threadHooks({} as never, () => 0)).toThrow(/threadHooks needs a notifier/); }
    { const notifier = { threadReply: async () => {}, readUpdates: async () => [] } as never; expect(typeof threadHooks(notifier, () => 0).inbound).toBe("function"); }
  });
});
