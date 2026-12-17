import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("corp flywheel key re-register after shred", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("rejects re-registering a shredded key and keeps export blocked", async () => {
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const base = "/mock/corp/evolution/flywheel";

    const registered = await post(`${base}/keys`, { keyId: "k1", memberId: "m1", memberAge: 28 });
    expect(registered.status).toBe(201);
    expect((registered.json.key as Record<string, unknown>).status).toBe("active");

    const shredded = await post(`${base}/keys/k1/shred`, {});
    expect(shredded.status).toBe(200);
    expect((shredded.json.key as Record<string, unknown>).status).toBe("shredded");

    const reregistered = await post(`${base}/keys`, { keyId: "k1", memberId: "m2", memberAge: 31 });
    expect(reregistered.status).toBe(409);
    expect(reregistered.json.code).toBe("KEY_ALREADY_EXISTS");

    const exported = await post(`${base}/export`, { epsilon: 1.0, keyId: "k1", recordCount: 1 });
    expect(exported.status).toBe(410);
    expect(exported.json.code).toBe("KEY_CRYPTO_SHREDDED");
  });
});
