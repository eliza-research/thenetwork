import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

// An accepted (2xx) send whose receipt body is not a usable receipt must fail
// as the retryable ChannelSendError the client already throws for a missing
// message id, so the queue retries with the same idempotency key. A null body
// escapes as a raw TypeError, and a blank id is accepted as a receipt:
// the queue then records unknown_acceptance and receipt lookups poll with a
// blank provider message id that can never resolve. The adapter's receipt
// path already treats a missing id as absent; the send path must too.
const clientReturning = (body: unknown) =>
  new BlooioClient({
    apiKey: "synthetic-receipt-test",
    fetch: async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
  });

const send = (client: BlooioClient) =>
  client.send({ to: "+12125550101", text: "hi", idempotencyKey: "receipt-1" }).catch((e: unknown) => e);

describe("BlooioClient accepted-send receipt validation", () => {
  test("a null receipt body is retryable, not a TypeError", async () => {
    const err = await send(clientReturning("null"));
    expect(err).toBeInstanceOf(ChannelSendError);
    if (err instanceof ChannelSendError) {
      expect(err.failure).toBe("retryable");
      expect(err.status).toBe(201);
    }
  });

  test("a blank message id is not an accepted receipt", async () => {
    for (const body of [{ id: "", status: "queued" }, { data: { message_id: "  ", status: "queued" } }]) {
      const err = await send(clientReturning(body));
      expect(err).toBeInstanceOf(ChannelSendError);
      if (err instanceof ChannelSendError) expect(err.failure).toBe("retryable");
    }
  });

  test("a blank chat_id does not replace the chat the send targeted", async () => {
    const client = new BlooioClient({
      apiKey: "synthetic-receipt-test",
      fetch: async () =>
        new Response(JSON.stringify({ id: "msg-1", chat_id: "", status: "queued" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    });
    const receipt = await client.send({ to: "chat:chat-9", text: "hi", idempotencyKey: "receipt-2" });
    expect(receipt.providerMessageId).toBe("msg-1");
    expect(receipt.chatId).toBe("chat-9");
  });

  test("a normal receipt still passes through", async () => {
    const receipt = await clientReturning({ data: { id: "msg-1", chat_id: "chat-1", status: "sent" } }).send({
      to: "+12125550101",
      text: "hi",
      idempotencyKey: "receipt-3",
    });
    expect(receipt.providerMessageId).toBe("msg-1");
    expect(receipt.chatId).toBe("chat-1");
    expect(receipt.status).toBe("sent");
  });
});
