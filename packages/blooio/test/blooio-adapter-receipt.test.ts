import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";
import { BlooioApiError } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

// spec/outboundReceipt.md, "An uncertain send waits for a receipt instead of sending again":
// a resend is allowed only when the provider confirms it never admitted the key. A cache-miss
// lookup that queries by idempotency key cannot confirm that.
describe("BlooioAdapter receipt lookup", () => {
  test("cache miss without a provider message id is uncertain, never not_found", async () => {
    const queried: string[] = [];
    const client = {
      async getMessageStatus(_chatId: string, messageId: string) {
        queried.push(messageId);
        throw new BlooioApiError("not found", 404);
      },
    };
    const adapter = new BlooioAdapter(client as never);
    const err = await adapter.receipt({
      to: "+12125550101",
      text: "hello",
      idempotencyKey: "tn:row-1",
    }).catch(e => e);
    expect(err).toBeInstanceOf(ChannelSendError);
    expect(err.code).not.toBe("not_found");
    expect(err.failure).toBe("retryable");
    expect(queried).toEqual([]);
  });

  test("a known provider message id still maps 404 to not_found", async () => {
    const client = {
      async getMessageStatus() {
        throw new BlooioApiError("not found", 404);
      },
    };
    const adapter = new BlooioAdapter(client as never);
    const err = await adapter.receipt({
      to: "+12125550101",
      text: "hello",
      idempotencyKey: "tn:row-1",
      providerMessageId: "msg_123",
    }).catch(e => e);
    expect(err).toBeInstanceOf(ChannelSendError);
    expect(err.code).toBe("not_found");
  });

  test("padded provider ids are trimmed and blank ids keep the known ids", async () => {
    const padded = new BlooioAdapter({
      async getMessageStatus() {
        return { data: { id: "  msg_123  ", chat_id: " chat_abc ", status: "delivered" } };
      },
    } as never);
    await expect(padded.receipt({
      to: "+12125550101", text: "hello", idempotencyKey: "tn:row-2",
      providerMessageId: "msg_123", chatId: "chat_abc",
    })).resolves.toMatchObject({ providerMessageId: "msg_123", chatId: "chat_abc", status: "delivered" });

    const blank = new BlooioAdapter({
      async getMessageStatus() {
        return { data: { id: "   ", message_id: " ", chat_id: "  ", status: "sent" } };
      },
    } as never);
    await expect(blank.receipt({
      to: "+12125550101", text: "hello", idempotencyKey: "tn:row-3",
      providerMessageId: "msg_9", chatId: "chat_9",
    })).resolves.toMatchObject({ providerMessageId: "msg_9", chatId: "chat_9", status: "sent" });
  });
});
