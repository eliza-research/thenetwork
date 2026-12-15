import { describe, expect, test } from "vitest";
import { threadHooks } from "../src/wiring.ts";

describe("notify-threadhooks-channel-normalise", () => {
  test("notify-threadhooks-channel-normalise", async () => {
    { const seen: string[] = []; const hooks = threadHooks({ threadReply: async (_p: string, ch: string) => { seen.push(ch); }, readUpdates: async (_p: string, ch: string) => { seen.push(ch); return []; } } as never, () => 1000); await hooks.inbound("p1", " SMS " as never); await hooks.readUpdates("p1", " Telegram " as never); expect(seen).toEqual(["sms", "telegram"]); }
    { await hooks.readUpdates("p1"); expect(seen.at(-1)).toBe("imessage"); }
  });
});
