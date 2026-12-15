import { describe, expect, test } from "vitest";
import { threadHooks } from "../src/wiring.ts";

describe("notify-threadhooks-channel-case", () => {
  test("notify-threadhooks-channel-case", async () => {
    const seen: string[] = []; const hooks = threadHooks({ threadReply: async (_p: string, ch: string) => { seen.push(ch); }, readUpdates: async (_p: string, ch: string) => { seen.push(ch); return []; } } as never, () => 1000); await hooks.inbound("p1", " SMS " as never); await hooks.readUpdates("p1", "IMessage" as never); expect(seen).toEqual(["sms", "imessage"]);
    await hooks.readUpdates("p1"); expect(seen[2]).toBe("imessage");
  });
});
