import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp channels delivery receipt order", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  const sendSms = async (to: string) => {
    const sent = await post("/mock/corp/channels/sms/send", { to, body: "hello" });
    expect(sent.status).toBe(201);
    return String((sent.json.message as Record<string, unknown>).id);
  };

  const receipt = (id: string, status: string) =>
    post(`/mock/corp/channels/messages/${id}/receipt`, { status });

  const storedStatus = async (id: string) => {
    const res = await fetch(`${mock.url}/mock/corp/channels/messages`);
    const json = (await res.json()) as { messages: Array<Record<string, unknown>> };
    return json.messages.find((m) => m.id === id)?.status;
  };

  it("does not let a late receipt regress a read or failed message", async () => {
    const readId = await sendSms("+12125550101");
    expect((await receipt(readId, "delivered")).status).toBe(200);
    expect((await receipt(readId, "delivered")).status).toBe(200);
    expect((await receipt(readId, "read")).status).toBe(200);

    expect((await receipt(readId, "delivered")).status).toBe(409);
    expect((await receipt(readId, "sent")).status).toBe(409);
    expect((await receipt(readId, "failed")).status).toBe(409);
    expect(await storedStatus(readId)).toBe("read");
    expect((await receipt(readId, "read")).status).toBe(200);

    const failedId = await sendSms("+12125550102");
    expect((await receipt(failedId, "failed")).status).toBe(200);
    expect((await receipt(failedId, "delivered")).status).toBe(409);
    expect(await storedStatus(failedId)).toBe("failed");

    const deliveredId = await sendSms("+12125550103");
    expect((await receipt(deliveredId, "delivered")).status).toBe(200);
    expect((await receipt(deliveredId, "failed")).status).toBe(409);
    expect(await storedStatus(deliveredId)).toBe("delivered");
  });
});
