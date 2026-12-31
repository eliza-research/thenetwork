import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

describe("BlooioClient chat targets", () => {
  test("a chat: target with no id is invalid, not a direct message to the literal target", async () => {
    let calls = 0;
    const client = new BlooioClient({
      apiKey: "test-key",
      fetch: async () => { calls++; return new Response("{}"); },
    });
    for (const to of ["chat:", "chat:   "]) {
      const err = await client.send({ to, text: "hi", idempotencyKey: "k1" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ChannelSendError);
      expect((err as ChannelSendError).failure).toBe("invalid");
    }
    expect(calls).toBe(0);
  });

  test("a padded chat id routes to the trimmed chat", async () => {
    const urls: string[] = [];
    const client = new BlooioClient({
      apiKey: "test-key",
      fetch: async (input) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ data: { id: "m1", status: "queued" } }), { status: 201 });
      },
    });
    await client.send({ to: "chat: abc ", text: "hi", idempotencyKey: "k2" });
    expect(urls).toEqual(["https://api.blooio.com/v4/chats/abc/messages"]);
  });
});
