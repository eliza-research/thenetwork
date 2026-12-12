import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp demand exchange age and utility bounds", () => {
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

  async function post(path: string, body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function admit(body: Record<string, unknown>) {
    return post("/mock/corp/demand-exchange/admissions", body);
  }

  it("Stage 1 rejects a minor member", async () => {
    const res = await admit({ expectedUtility: 90, memberAge: 17 });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_ADMISSION_PROHIBITED");
  });

  it("Stage 1 rejects a minor age sent as a string", async () => {
    const res = await admit({ expectedUtility: 90, memberAge: "15" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_ADMISSION_PROHIBITED");
  });

  it("Stage 1 rejects a member above the maximum matchable age", async () => {
    const res = await admit({ expectedUtility: 90, memberAge: 121 });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_MEMBER_AGE");
  });

  it("Stage 1 rejects utility above the ceiling", async () => {
    const res = await admit({ expectedUtility: 101 });
    expect(res.status).toBe(422);
    expect(res.json.code).toBe("UTILITY_ABOVE_CEILING");
  });

  it("Stage 1 admits an adult at the utility ceiling", async () => {
    const res = await admit({ expectedUtility: 100, memberAge: 18 });
    expect(res.status).toBe(201);
  });

  it("Stage 1 still admits without a member age", async () => {
    const res = await admit({ expectedUtility: 78 });
    expect(res.status).toBe(201);
  });

  it("Stage 2 rejects a minor age sent as a string", async () => {
    const adm = await admit({ expectedUtility: 84 });
    expect(adm.status).toBe(201);
    const admissionId = String((adm.json.admission as Record<string, unknown>).id);
    const res = await post("/mock/corp/demand-exchange/fills", {
      admissionId,
      sponsorId: "sp_age",
      memberId: "m_str",
      memberAge: "15",
      holdoutBucket: 42,
      bidCents: 200,
    });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_COMMERCIAL_PROHIBITED");
  });

  it("Stage 2 rejects a member above the maximum matchable age", async () => {
    const adm = await admit({ expectedUtility: 84 });
    expect(adm.status).toBe(201);
    const admissionId = String((adm.json.admission as Record<string, unknown>).id);
    const res = await post("/mock/corp/demand-exchange/fills", {
      admissionId,
      sponsorId: "sp_age",
      memberId: "m_old",
      memberAge: 121,
      holdoutBucket: 42,
      bidCents: 200,
    });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_MEMBER_AGE");
  });

  it("Stage 2 accepts the oldest matchable age", async () => {
    const adm = await admit({ expectedUtility: 84 });
    expect(adm.status).toBe(201);
    const admissionId = String((adm.json.admission as Record<string, unknown>).id);
    const res = await post("/mock/corp/demand-exchange/fills", {
      admissionId,
      sponsorId: "sp_age",
      memberId: "m_max",
      memberAge: 120,
      holdoutBucket: 42,
      bidCents: 200,
    });
    expect(res.status).toBe(201);
  });
});
