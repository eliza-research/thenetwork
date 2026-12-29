import { describe, expect, test } from "vitest";
import { BlooioClient, toStatus, toTransport } from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

// The send path must read the provider's status and protocol spellings the way the
// adapter's receipt path already reads them. A cased or padded "Failed" read as the
// "queued" fallback keeps a failed send waiting instead of failing it, and an
// "Accepted" status fails the known-status check that guards OTP sends, so an
// accepted send is retried as if its outcome were unknown.
describe("BlooioClient status and transport spellings", () => {
  test("a cased or padded status is the status it names", () => {
    expect(toStatus("Failed")).toBe("failed");
    expect(toStatus("FAILED")).toBe("failed");
    expect(toStatus(" Delivered ")).toBe("delivered");
    expect(toStatus("sent")).toBe("sent");
  });

  test("pending and accepted are queued, as on the receipt path", () => {
    expect(toStatus("pending")).toBe("queued");
    expect(toStatus("Accepted")).toBe("queued");
  });

  test("an unknown status still falls back instead of being invented", () => {
    expect(toStatus("processing")).toBe("queued");
    expect(toStatus(undefined)).toBe("queued");
  });

  test("a cased or padded protocol is the transport it names", () => {
    expect(toTransport("iMessage")).toBe("imessage");
    expect(toTransport("SMS")).toBe("sms");
    expect(toTransport(" RCS ")).toBe("rcs");
    expect(toTransport("carrier-pigeon")).toBeUndefined();
  });

  test("a known-status send accepts the provider's accepted spelling", async () => {
    const client = new BlooioClient({
      apiKey: "test-key",
      requireKnownSendStatus: true,
      fetch: async () =>
        new Response(JSON.stringify({ data: { id: "msg-1", chat_id: "chat-1", status: "Accepted", protocol: "iMessage" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    });
    const receipt = await client.send({ to: "+12125550101", text: "hi", idempotencyKey: "status-case-1" });
    expect(receipt.status).toBe("queued");
    expect(receipt.transport).toBe("imessage");
  });

  test("a known-status send still rejects an unknown status", async () => {
    const client = new BlooioClient({
      apiKey: "test-key",
      requireKnownSendStatus: true,
      fetch: async () =>
        new Response(JSON.stringify({ data: { id: "msg-1", status: "processing" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    });
    const err = await client.send({ to: "+12125550101", text: "hi", idempotencyKey: "status-case-2" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelSendError);
    if (err instanceof ChannelSendError) expect(err.failure).toBe("retryable");
  });
});
