import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;
const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${mock.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function get(path: string) {
  const res = await fetch(`${mock.url}${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function admit(): Promise<string> {
  const res = await post("/mock/corp/demand-exchange/admissions", { expectedUtility: 84 });
  expect(res.status).toBe(201);
  return res.body.admission.id as string;
}

describe("demand exchange rejects a negative bid", () => {
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await post("/_mock/reset", { seed: 42, startMs });
  });

  it("rejects a negative bidCents instead of clamping it to zero", async () => {
    const admissionId = await admit();
    const res = await post("/mock/corp/demand-exchange/fills", {
      admissionId,
      sponsorId: "sp_neg",
      memberId: "m_neg",
      memberAge: 30,
      holdoutBucket: 42,
      bidCents: -10,
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("BID_BELOW_FLOOR");
  });

  it("rejects a negative bidCents given as a string", async () => {
    const admissionId = await admit();
    const res = await post("/mock/corp/demand-exchange/fills", {
      admissionId,
      sponsorId: "sp_neg",
      memberId: "m_neg",
      memberAge: 30,
      holdoutBucket: 42,
      bidCents: "-10",
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("BID_BELOW_FLOOR");
  });

  it("still accepts a bid of zero", async () => {
    const admissionId = await admit();
    const res = await post("/mock/corp/demand-exchange/fills", {
      admissionId,
      sponsorId: "sp_zero",
      memberId: "m_zero",
      memberAge: 30,
      holdoutBucket: 42,
      bidCents: 0,
    });
    expect(res.status).toBe(201);
    expect(res.body.fill.bidCents).toBe(0);
  });

  it("records no fill for a rejected bid, then accepts a positive bid", async () => {
    const admissionId = await admit();
    const rejected = await post("/mock/corp/demand-exchange/fills", {
      admissionId,
      sponsorId: "sp_neg",
      memberId: "m_neg",
      memberAge: 30,
      holdoutBucket: 42,
      bidCents: -10,
    });
    expect(rejected.status).toBe(422);
    const before = await get("/mock/corp/demand-exchange/fills");
    expect(before.body.total).toBe(0);
    const accepted = await post("/mock/corp/demand-exchange/fills", {
      admissionId,
      sponsorId: "sp_pos",
      memberId: "m_pos",
      memberAge: 30,
      holdoutBucket: 42,
      bidCents: 200,
    });
    expect(accepted.status).toBe(201);
    const after = await get("/mock/corp/demand-exchange/fills");
    expect(after.body.total).toBe(1);
  });
});
