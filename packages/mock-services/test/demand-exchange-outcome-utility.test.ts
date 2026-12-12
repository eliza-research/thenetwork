import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesHandle } from "../src/index.ts";

let mock: MockServicesHandle;
let base: string;

beforeAll(async () => {
  mock = await startMockServices({ port: 0 });
  base = mock.url;
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  await fetch(`${base}/__mock/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seed: "demand-exchange-outcome-utility-test" }),
  });
});

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function commercialFillId(): Promise<string> {
  const admission = await post("/mock/corp/demand-exchange/admissions", {
    slotKey: "slot_utility_range",
    expectedUtility: 84,
  });
  expect(admission.status).toBe(201);
  const fill = await post("/mock/corp/demand-exchange/fills", {
    admissionId: admission.json.admission.id,
    sponsorId: "sponsor_utility",
    memberId: "m_adult",
    holdoutBucket: 42,
    bidCents: 250,
  });
  expect(fill.status).toBe(201);
  expect(fill.json.fill.outcome).toBe("commercial_filled");
  return fill.json.fill.id as string;
}

async function calibration() {
  const res = await fetch(`${base}/mock/corp/demand-exchange/calibration`);
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

describe("corp demand-exchange outcome actualUtility range", () => {
  it("rejects actualUtility above 100 and records no calibration sample", async () => {
    const fillId = await commercialFillId();
    const outcome = await post("/mock/corp/demand-exchange/outcomes", {
      fillId,
      actualUtility: 150,
    });
    expect(outcome.status).toBe(422);
    expect(outcome.json.code).toBe("ACTUAL_UTILITY_OUT_OF_RANGE");
    expect((await calibration()).sampleCount).toBe(0);
  });

  it("rejects actualUtility below 0 and records no calibration sample", async () => {
    const fillId = await commercialFillId();
    const outcome = await post("/mock/corp/demand-exchange/outcomes", {
      fillId,
      actualUtility: -5,
    });
    expect(outcome.status).toBe(422);
    expect(outcome.json.code).toBe("ACTUAL_UTILITY_OUT_OF_RANGE");
    expect((await calibration()).sampleCount).toBe(0);
  });

  it("accepts the boundary values 0 and 100 on separate fills", async () => {
    const firstFillId = await commercialFillId();
    const first = await post("/mock/corp/demand-exchange/outcomes", {
      fillId: firstFillId,
      actualUtility: 0,
    });
    expect(first.status).toBe(201);
    const secondFillId = await commercialFillId();
    const second = await post("/mock/corp/demand-exchange/outcomes", {
      fillId: secondFillId,
      actualUtility: 100,
    });
    expect(second.status).toBe(201);
    const summary = await calibration();
    expect(summary.sampleCount).toBe(2);
    expect(summary.actualMean).toBe(50);
  });
});
