import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp-compute-pool contributor age", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses a minor contributor whose age arrives as a string instead of defaulting to adult", async () => {
    const create = (body: Record<string, unknown>) =>
      fetch(`${mock.url}/mock/corp/compute-pool/batches`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // A numeric minor age is refused.
    const numeric = await create({ contributorId: "minor_num", tier: "webgpu", contributorAge: 12 });
    expect(numeric.status).toBe(403);
    expect(((await numeric.json()) as Record<string, unknown>).code).toBe("MINOR_WORKLOAD_PROHIBITED");

    // The same age as a string used to fall back to ADULT_AGE and be accepted.
    const stringAge = await create({ contributorId: "minor_str", tier: "webgpu", contributorAge: "12" });
    expect(stringAge.status).toBe(403);
    expect(((await stringAge.json()) as Record<string, unknown>).code).toBe("MINOR_WORKLOAD_PROHIBITED");

    // A non-numeric age value cannot prove the contributor is an adult either.
    const objectAge = await create({ contributorId: "minor_obj", tier: "webgpu", contributorAge: { years: 12 } });
    expect(objectAge.status).toBe(403);

    // An adult age, and an omitted age, still pass.
    expect((await create({ contributorId: "adult", tier: "webgpu", contributorAge: 30 })).status).toBe(201);
    expect((await create({ contributorId: "adult_omitted", tier: "webgpu" })).status).toBe(201);
  });

  it("refuses a contributor above the maximum age and accepts the maximum age", async () => {
    const create = (body: Record<string, unknown>) =>
      fetch(`${mock.url}/mock/corp/compute-pool/batches`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const above = await create({ contributorId: "above_max", tier: "webgpu", contributorAge: 121 });
    expect(above.status).toBe(403);
    expect(((await above.json()) as Record<string, unknown>).code).toBe("INVALID_CONTRIBUTOR_AGE");

    expect((await create({ contributorId: "at_max", tier: "webgpu", contributorAge: 120 })).status).toBe(201);
  });
});
