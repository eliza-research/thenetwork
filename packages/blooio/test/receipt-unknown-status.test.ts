import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";
import { BlooioClient } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

function adapterReturning(body: unknown) {
  const client = new BlooioClient({
    apiKey: "synthetic-receipt-test",
    fetch: async () => Response.json(body, { status: 200 }),
  });
  return new BlooioAdapter(client, "+12125550100");
}

const request = {
  to: "+12125550199",
  text: "Hello",
  idempotencyKey: "tn:receipt-unknown-1",
  providerMessageId: "msg_123",
  chatId: "chat_abc",
};

describe("BlooioAdapter.receipt status handling", () => {
  test("an unrecognized provider status stays uncertain instead of becoming sent", async () => {
    const adapter = adapterReturning({ data: { id: "msg_123", chat_id: "chat_abc", status: "processing" } });
    await expect(adapter.receipt(request)).rejects.toMatchObject({
      name: ChannelSendError.name,
      failure: "retryable",
    });
    await expect(adapter.receipt(request)).rejects.not.toMatchObject({ code: "not_found" });
  });

  test("a receipt body with no status stays uncertain instead of becoming sent", async () => {
    const adapter = adapterReturning({ data: { id: "msg_123", chat_id: "chat_abc" } });
    await expect(adapter.receipt(request)).rejects.toMatchObject({
      name: ChannelSendError.name,
      failure: "retryable",
    });
  });

  test("known statuses still resolve, including pending as queued", async () => {
    await expect(
      adapterReturning({ data: { id: "msg_123", chat_id: "chat_abc", status: "delivered" } }).receipt(request),
    ).resolves.toMatchObject({ providerMessageId: "msg_123", status: "delivered" });
    await expect(
      adapterReturning({ data: { id: "msg_123", chat_id: "chat_abc", status: "pending" } }).receipt(request),
    ).resolves.toMatchObject({ providerMessageId: "msg_123", status: "queued" });
  });
});
