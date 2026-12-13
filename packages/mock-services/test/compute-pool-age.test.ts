import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp compute pool contributor age gate", () => {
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

  async function submitBatch(body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/mock/corp/compute-pool/batches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  const base = {
    contributorId: "c_age",
    tier: "webgpu",
    tokensProcessed: 10_000,
    rewardCents: 50,
  };

  it("rejects a minor contributor", async () => {
    const res = await submitBatch({ ...base, contributorAge: 17 });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_WORKLOAD_PROHIBITED");
  });

  it("rejects a minor age sent as a string", async () => {
    const res = await submitBatch({ ...base, contributorAge: "15" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_WORKLOAD_PROHIBITED");
  });

  it("rejects a contributor above the maximum matchable age", async () => {
    const res = await submitBatch({ ...base, contributorAge: 121 });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_CONTRIBUTOR_AGE");
  });

  it("rejects an above-maximum age sent as a string", async () => {
    const res = await submitBatch({ ...base, contributorAge: "121" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_CONTRIBUTOR_AGE");
  });

  it("accepts the oldest matchable age", async () => {
    const res = await submitBatch({ ...base, contributorAge: 120 });
    expect(res.status).toBe(201);
  });

  it("accepts an adult contributor and a missing age", async () => {
    expect((await submitBatch({ ...base, contributorAge: 18 })).status).toBe(201);
    expect((await submitBatch({ ...base })).status).toBe(201);
  });

  it.each([18.5, 119.75])("rejects a fractional contributor age %s", async contributorAge => {
    const res = await submitBatch({ ...base, contributorAge });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_CONTRIBUTOR_AGE");
  });

  it.each(["18", "120", null, true, { years: 28 }])("does not coerce an unsupported age %s", async contributorAge => {
    expect((await submitBatch({ ...base, contributorAge })).status).toBe(403);
  });
});
