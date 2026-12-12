import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp missions proof promoter age range", () => {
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

  async function submitProof(body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/mock/corp/missions/proofs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  function proofBody(tag: string, extra: Record<string, unknown> = {}) {
    return {
      promoterId: `promo_${tag}`,
      phoneNumber: "+12125550199",
      phoneLineType: "mobile",
      qrCode: `QR-${tag}`,
      nonce: `NONCE-${tag}`,
      mediaHash: `SHA256-${tag}`,
      ...extra,
    };
  }

  it("rejects a minor promoter", async () => {
    const res = await submitProof(proofBody("minor", { promoterAge: 17 }));
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_MISSION_PROHIBITED");
  });

  it("rejects a minor age sent as a string", async () => {
    const res = await submitProof(proofBody("minor-str", { promoterAge: "15" }));
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_MISSION_PROHIBITED");
  });

  it("rejects a promoter above the maximum matchable age", async () => {
    const res = await submitProof(proofBody("over-max", { promoterAge: 121 }));
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_PROMOTER_AGE");
  });

  it("accepts the oldest matchable age, the youngest adult, and a missing age", async () => {
    expect((await submitProof(proofBody("age-120", { promoterAge: 120 }))).status).toBe(201);
    expect((await submitProof(proofBody("age-18", { promoterAge: 18 }))).status).toBe(201);
    expect((await submitProof(proofBody("age-missing"))).status).toBe(201);
  });
});
