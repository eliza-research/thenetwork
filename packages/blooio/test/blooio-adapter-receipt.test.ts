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

  test("a superseded message is a terminal failure, not an unknown status", async () => {
    const client = {
      async getMessageStatus() {
        return { data: { id: "msg_123", chat_id: "chat_1", status: "superseded", protocol: "whatsapp_business" } };
      },
    };
    const adapter = new BlooioAdapter(client as never);
    const receipt = await adapter.receipt({
      to: "+12125550101",
      text: "hello",
      idempotencyKey: "tn:row-1",
      providerMessageId: "msg_123",
    });
    expect(receipt.status).toBe("failed");
  });
});
