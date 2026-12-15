import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-adapter-typing-padded-chat", () => {
  test("bloo-adapter-typing-padded-chat", async () => {
    const seen: string[] = [];
    const client = { startTyping: async (id: string) => { seen.push(id); }, stopTyping: async (id: string) => { seen.push(id); }, markRead: async (id: string) => { seen.push(id); } };
    const adapter = new BlooioAdapter(client as never);
    await adapter.startTyping(" chat1 "); await adapter.stopTyping(" chat1 "); await adapter.markRead(" chat1 ");
    expect(seen).toEqual(["chat1", "chat1", "chat1"]);
  });
});
