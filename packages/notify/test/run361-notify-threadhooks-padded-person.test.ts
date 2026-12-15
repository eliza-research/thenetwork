import { describe, expect, test } from "vitest";
import { threadHooks } from "../src/wiring.ts";

describe("notify-threadhooks-padded-person", () => {
  test("notify-threadhooks-padded-person", async () => {
    { const seen: string[] = []; const hooks = threadHooks({ threadReply: async (p: string) => { seen.push(p); }, readUpdates: async (p: string) => { seen.push(p); return []; } } as never, () => 1000); await hooks.inbound(" p1 ", "sms"); await hooks.readUpdates(" p1 "); expect(seen).toEqual(["p1", "p1"]); }
    { await hooks.inbound("p2", "sms"); expect(seen.at(-1)).toBe("p2"); }
  });
});
