import { describe, expect, test } from "vitest";
import { threadHooks } from "../src/wiring.ts";

describe("notify-threadhooks-blank-person", () => {
  test("notify-threadhooks-blank-person", async () => {
    let calls = 0; const hooks = threadHooks({ threadReply: async () => { calls++; }, readUpdates: async () => { calls++; return [{ summary: "x" }]; } } as never, () => 1000); await hooks.inbound("  ", "sms"); expect(await hooks.readUpdates("")).toEqual({ items: [] }); expect(calls).toBe(0);
    await hooks.inbound("p1", "sms"); expect(calls).toBe(1);
  });
});
