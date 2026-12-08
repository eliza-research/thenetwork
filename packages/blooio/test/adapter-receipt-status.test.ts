import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";
import { ChannelSendError } from "../src/types.ts";
import type { BlooioClient } from "../src/blooio/client.ts";

const adapterReturning = (raw: unknown) =>
  new BlooioAdapter({ getMessageStatus: async () => raw } as unknown as BlooioClient);

const req = { to: "+12125550101", text: "hi", idempotencyKey: "k1", chatId: "chat-1", providerMessageId: "msg-1" };

describe("BlooioAdapter receipt status", () => {
  test("an unknown or missing provider status is unknown, never accepted", async () => {
    for (const raw of [
      { data: { id: "msg-1", status: "undelivered" } },
      { data: { id: "msg-1" } },
      { data: { id: "msg-1", status: 42 } },
      {},
    ]) {
      const err = await adapterReturning(raw).receipt(req).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ChannelSendError);
      expect((err as ChannelSendError).failure).toBe("unknown");
    }
  });

  test("documented lifecycle statuses pass through", async () => {
    for (const status of ["queued", "sent", "delivered", "read", "failed"] as const) {
      expect((await adapterReturning({ data: { id: "msg-1", status } }).receipt(req)).status).toBe(status);
    }
    expect((await adapterReturning({ data: { id: "msg-1", status: "pending" } }).receipt(req)).status).toBe("queued");
    expect((await adapterReturning({ data: { id: "msg-1", status: "accepted" } }).receipt(req)).status).toBe("queued");
  });
});
