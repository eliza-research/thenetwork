import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";
describe("BlooioClient blank send payload", () => {
  test("whitespace-only text and blank media urls are invalid, with no request made", async () => {
    let calls = 0;
    const client = new BlooioClient({ apiKey: "test-key", fetch: async () => { calls++; return new Response("{}", { status: 201 }); } });
    for (const req of [
      { to: "+12125550101", text: "   ", idempotencyKey: "blank-1" },
      { to: "+12125550101", text: "", mediaUrls: [""], idempotencyKey: "blank-2" },
      { to: "+12125550101", text: " \n", mediaUrls: ["  "], idempotencyKey: "blank-3" },
    ]) {
      const err = await client.send(req).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ChannelSendError);
      if (err instanceof ChannelSendError) expect(err.failure).toBe("invalid");
    }
    expect(calls).toBe(0);
  });
  test("blank media entries are dropped and real content still sends", async () => {
    let sent: Record<string, unknown> = {};
    const client = new BlooioClient({ apiKey: "test-key", fetch: async (_i: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ id: "msg-1", status: "queued" }), { status: 201, headers: { "content-type": "application/json" } });
    } });
    const receipt = await client.send({ to: "+12125550101", text: "  ", mediaUrls: ["", " https://media.blooio.com/a.jpg "], idempotencyKey: "blank-4" });
    expect(receipt.providerMessageId).toBe("msg-1");
    expect(sent.text).toBeUndefined();
    expect(sent.attachments).toEqual(["https://media.blooio.com/a.jpg"]);
  });
});
