import { describe, expect, test } from "vitest";
import {
  BLOOIO_MAX_RESPONSE_BYTES,
  BlooioApiError,
  BlooioClient,
} from "../src/blooio/client.ts";
import { ChannelSendError } from "../src/types.ts";

const CAP = BLOOIO_MAX_RESPONSE_BYTES;
const CHUNK = 64 * 1024;

function streamedJson(totalBytes: number, init: ResponseInit = {}) {
  const state = { cancelled: false };
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(CHUNK, totalBytes - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body, init), state };
}

function clientWith(response: Response): BlooioClient {
  return new BlooioClient({ apiKey: "test-key", fetch: async () => response });
}

const sendRequest = { to: "+12125550101", text: "hi", idempotencyKey: "cap-1" };

describe("BlooioClient response body cap", () => {
  test("refuses an oversized GET body and cancels the stream", async () => {
    const { response, state } = streamedJson(CAP + 3 * CHUNK, { status: 200 });
    await expect(clientWith(response).getMe()).rejects.toBeInstanceOf(BlooioApiError);
    expect(state.cancelled).toBe(true);
  });

  test("accepts a valid response at the byte limit and refuses one byte more", async () => {
    const text = JSON.stringify({ data: { valid: true } }).padEnd(CAP);
    await expect(clientWith(new Response(text)).getMe()).resolves.toEqual({ valid: true });
    await expect(clientWith(new Response(text + " ")).getMe()).rejects.toBeInstanceOf(BlooioApiError);
  });

  test("cancels an unread body when the declared length exceeds the cap", async () => {
    const { response, state } = streamedJson(CAP + CHUNK, {
      headers: { "content-length": String(CAP + CHUNK) },
    });
    await expect(clientWith(response).getMe()).rejects.toBeInstanceOf(BlooioApiError);
    expect(state.cancelled).toBe(true);
  });

  test("treats an oversized send receipt as retryable", async () => {
    const { response, state } = streamedJson(CAP + 3 * CHUNK, { status: 201 });
    const error = await clientWith(response).send(sendRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelSendError);
    expect((error as ChannelSendError).failure).toBe("retryable");
    expect(state.cancelled).toBe(true);
  });

  test("keeps retry-after when a 429 body is oversized", async () => {
    const { response } = streamedJson(CAP + CHUNK, {
      status: 429,
      headers: { "retry-after": "5" },
    });
    const error = await clientWith(response).send(sendRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelSendError);
    expect((error as ChannelSendError).failure).toBe("retryable");
    expect((error as ChannelSendError).retryAfterMs).toBe(5000);
  });

  test("still parses a normal-sized JSON reply", async () => {
    const response = new Response(
      JSON.stringify({ data: { auth_type: "api_key", valid: true, organization_id: "org-1" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    await expect(clientWith(response).getMe()).resolves.toEqual({
      auth_type: "api_key",
      valid: true,
      organization_id: "org-1",
    });
  });

  test("best-effort calls cancel the response body", async () => {
    const { response, state } = streamedJson(CHUNK, { status: 200 });
    await clientWith(response).startTyping("chat-1");
    expect(state.cancelled).toBe(true);
  });
});
