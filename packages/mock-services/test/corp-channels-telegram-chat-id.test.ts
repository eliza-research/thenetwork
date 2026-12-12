import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function jsonPost(
  url: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

describe("corp-channels telegram numeric chat_id", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("numeric chat_id is accepted on the direct telegram route", async () => {
    const res = await jsonPost(`${server.url}/mock/corp/channels/telegram/send`, {
      chat_id: 123456789,
      text: "Hello",
    });
    expect(res.status).toBe(201);
    const msg = res.json.message as Record<string, unknown>;
    expect(msg.to).toBe("123456789");
    expect(msg.deliveredChannel).toBe("telegram");
  });

  test("numeric chat_id is accepted on the bot sendMessage route", async () => {
    const res = await jsonPost(`${server.url}/mock/corp/channels/telegram/bot123:abc/sendMessage`, {
      chat_id: 987654321,
      text: "Hello",
    });
    expect(res.status).toBe(201);
    const result = res.json.result as Record<string, unknown>;
    expect((result.chat as Record<string, unknown>).id).toBe("987654321");
  });

  test("string chat_id still works", async () => {
    const res = await jsonPost(`${server.url}/mock/corp/channels/telegram/send`, {
      chat_id: "tg_user_1",
      text: "Hello",
    });
    expect(res.status).toBe(201);
  });

  test("STOP opt-out blocks a later numeric chat_id send for the same id", async () => {
    const base = `${server.url}/mock/corp/channels`;
    const stop = await jsonPost(`${base}/opt-out`, { to: "555000111", action: "stop" });
    expect(stop.status).toBe(200);
    const res = await jsonPost(`${base}/telegram/send`, { chat_id: 555000111, text: "Ping" });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe("OPTED_OUT");
  });
});
