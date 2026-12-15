import { describe, expect, test } from "vitest";
import { threadHooks } from "../src/wiring.ts";

describe("notify-threadhooks-now-nonfunction", () => {
  test("notify-threadhooks-now-nonfunction", async () => {
    expect(() => threadHooks({ threadReply: async () => {}, readUpdates: async () => [] } as never, 123 as never)).toThrow(/clock function/);
    const seen: number[] = []; const hooks = threadHooks({ threadReply: async (_p: string, _c: string) => { seen.push(1); }, readUpdates: async () => [] } as never, () => 1000); await hooks.inbound("p1", "imessage"); expect(seen).toEqual([1]);
  });
});
