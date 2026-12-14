import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function jsonPost(url: string, body: Record<string, unknown>) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("corp gpu sensitive workload flag spelling", () => {
  let mock: MockServicesServer;
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 49 });
  });
  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses string and numeric spellings of the sensitive flags", async () => {
    const base = `${mock.url}/mock/corp/gpu/jobs`;
    for (const body of [
      { containsMinorData: "true" },
      { containsMinorData: " TRUE " },
      { containsMinorData: 1 },
      { containsPii: "yes" },
      { containsPii: "1" },
    ]) {
      const res = await jsonPost(base, body);
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(res.json.code, JSON.stringify(body)).toBe("SENSITIVE_WORKLOAD_PROHIBITED");
    }
  });

  it("lets unset and false-spelled flags through", async () => {
    const base = `${mock.url}/mock/corp/gpu/jobs`;
    for (const body of [{}, { containsMinorData: false }, { containsMinorData: "false", containsPii: "no" }, { containsPii: 0 }]) {
      const res = await jsonPost(base, body);
      expect(res.status, JSON.stringify(body)).toBe(201);
    }
    const exact = await jsonPost(base, { containsMinorData: true });
    expect(exact.status).toBe(403);
    expect(exact.json.code).toBe("SENSITIVE_WORKLOAD_PROHIBITED");
  });
});
