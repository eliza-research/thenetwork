import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function createAccount(
  mock: MockServicesServer,
  body: string,
  contentType = "application/x-www-form-urlencoded",
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/accounts`, {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function listAccountIds(mock: MockServicesServer): Promise<string[]> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/accounts`);
  const json = (await res.json()) as { data: Array<{ id: string }> };
  return json.data.map((a) => a.id);
}

describe("stripe accounts create type validation", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST" });
  });

  test("unknown type is rejected and no account is created", async () => {
    const before = await listAccountIds(mock);
    const res = await createAccount(mock, "type=banana&email=a@example.test");
    expect(res.status).toBe(400);
    expect((res.json.error as { type: string }).type).toBe("invalid_request_error");
    expect((res.json.error as { message: string }).message).toContain("banana");
    expect(await listAccountIds(mock)).toEqual(before);
    const history = (await (await fetch(`${mock.url}/_mock/webhooks`)).json()) as {
      history: Array<{ service: string; eventType: string }>;
    };
    expect(history.history.filter((h) => h.service === "stripe" && h.eventType === "account.updated")).toHaveLength(0);
  });

  test("each valid type is accepted and stored", async () => {
    for (const type of ["custom", "express", "standard"]) {
      const res = await createAccount(mock, `type=${type}&email=${type}@example.test`);
      expect(res.status).toBe(200);
      expect(res.json.type).toBe(type);
      expect(typeof res.json.id).toBe("string");
    }
  });

  test("missing type defaults to express", async () => {
    const res = await createAccount(mock, "email=notype@example.test");
    expect(res.status).toBe(200);
    expect(res.json.type).toBe("express");
  });

  test("non-string type sent as JSON is rejected", async () => {
    const res = await createAccount(mock, JSON.stringify({ type: 123 }), "application/json");
    expect(res.status).toBe(400);
    expect((res.json.error as { type: string }).type).toBe("invalid_request_error");
  });
});
