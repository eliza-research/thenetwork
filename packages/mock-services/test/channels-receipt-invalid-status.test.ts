import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let server: MockServicesServer;

async function postJson(path: string, body: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, any>;
  return { res, json };
}

async function sendSms(): Promise<string> {
  const { res, json } = await postJson("/mock/corp/channels/sms/send", {
    to: "+15551234567",
    body: "hi",
  });
  expect(res.status).toBe(201);
  return json.message.id as string;
}

async function postReceipt(id: string, body: unknown) {
  return postJson(`/mock/corp/channels/messages/${encodeURIComponent(id)}/receipt`, body);
}

async function getMessageStatus(id: string): Promise<string | undefined> {
  const res = await fetch(`${server.url}/mock/corp/channels/messages`);
  expect(res.status).toBe(200);
  const json = (await res.json()) as { messages: Array<Record<string, any>> };
  return json.messages.find((message) => message.id === id)?.status;
}

describe("corp channels receipt status validation", () => {
  beforeAll(async () => {
    server = await startMockServices({
      seed: 42,
      startMs: Date.UTC(2026, 10, 18, 15, 0, 0),
    });
  });

  afterAll(async () => {
    await server.stop(true);
  });

  test("rejects an unknown receipt status and leaves the message sent", async () => {
    const id = await sendSms();
    const { res, json } = await postReceipt(id, { status: "banana" });
    expect(res.status).toBe(400);
    expect(json.code).toBe("invalid_status");
    expect(await getMessageStatus(id)).toBe("sent");
  });

  test("accepts valid receipt statuses case-insensitively", async () => {
    const id = await sendSms();
    const delivered = await postReceipt(id, { status: "Delivered" });
    expect(delivered.res.status).toBe(200);
    expect(await getMessageStatus(id)).toBe("delivered");

    const read = await postReceipt(id, { status: "READ" });
    expect(read.res.status).toBe(200);
    expect(await getMessageStatus(id)).toBe("read");
  });

  test("defaults a missing receipt status to delivered", async () => {
    const id = await sendSms();
    const { res } = await postReceipt(id, {});
    expect(res.status).toBe(200);
    expect(await getMessageStatus(id)).toBe("delivered");
  });
});
