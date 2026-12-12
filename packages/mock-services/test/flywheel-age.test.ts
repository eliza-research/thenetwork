import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp evolution flywheel adult age range", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(startMs),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs }),
    });
  });

  async function registerKey(body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/mock/corp/evolution/flywheel/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function exportBatch(body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/mock/corp/evolution/flywheel/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it("rejects a flywheel key for a minor age sent as a string", async () => {
    const res = await registerKey({ keyId: "k_minor_str", memberId: "m1", memberAge: "15" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_DATA_PROHIBITED");
  });

  it("rejects a flywheel key for a member above the maximum matchable age", async () => {
    const res = await registerKey({ keyId: "k_old", memberId: "m2", memberAge: 121 });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_MEMBER_AGE");
  });

  it("accepts a flywheel key for the oldest matchable age and a missing age", async () => {
    expect((await registerKey({ keyId: "k_120", memberId: "m3", memberAge: 120 })).status).toBe(201);
    expect((await registerKey({ keyId: "k_18", memberId: "m4", memberAge: 18 })).status).toBe(201);
    expect((await registerKey({ keyId: "k_noage", memberId: "m5" })).status).toBe(201);
  });

  it("rejects an export whose record carries a minor age as a string", async () => {
    const res = await exportBatch({
      epsilon: 1.0,
      records: [{ keyId: "k1", isMinor: false, age: "15" }],
    });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_DATA_PROHIBITED");
  });

  it("rejects an export whose record carries a numeric minor age", async () => {
    const res = await exportBatch({
      epsilon: 1.0,
      records: [{ keyId: "k1", isMinor: false, age: 17 }],
    });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_DATA_PROHIBITED");
  });

  it("accepts an export whose records are adults", async () => {
    const res = await exportBatch({
      epsilon: 1.0,
      records: [
        { keyId: "k1", isMinor: false, age: 28 },
        { keyId: "k2", isMinor: false, age: "31" },
      ],
    });
    expect(res.status).toBe(201);
  });
});
