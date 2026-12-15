import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-status-dot-segment-ids", () => {
  test("bloo-status-dot-segment-ids", async () => {
    const urls: string[] = [];
    const client = new BlooioClient({ apiKey: "k", fetch: async (url: string) => { urls.push(url); return new Response(JSON.stringify({ data: {} }), { status: 200 }); } } as never);
    await client.getMessageStatus("..", "..");
    expect(urls[0]).toContain("/chats/%2E%2E/messages/%2E%2E/status");
    await client.getMessageStatus("chat.1", "msg.2");
    expect(urls[1]).toContain("/chats/chat%2E1/messages/msg%2E2/status");
  });
});
