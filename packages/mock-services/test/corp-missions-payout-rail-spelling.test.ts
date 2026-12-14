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

describe("corp missions payout rail spelling", () => {
  let mock: MockServicesServer;
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 48 });
  });
  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses every respelling of the forbidden rail on campaign create", async () => {
    const base = `${mock.url}/mock/corp/missions`;
    for (const payoutRail of ["slop-cash", "slop cash", "slop.cash", "slopcash", "SLOP_CASH", " slop_cash_rail "]) {
      const res = await jsonPost(`${base}/campaigns`, { title: "Rail", city: "nyc", payoutRail });
      expect(res.status, payoutRail).toBe(400);
      expect(res.json.code, payoutRail).toBe("SLOP_CASH_FORBIDDEN");
    }
  });

  it("refuses a respelled rail on proof submit and lets plain rails through", async () => {
    const base = `${mock.url}/mock/corp/missions`;
    const proof = await jsonPost(`${base}/proofs`, {
      promoterId: "promo_rail", promoterAge: 30, payoutRail: "slop.cash",
    });
    expect(proof.status).toBe(400);
    expect(proof.json.code).toBe("SLOP_CASH_FORBIDDEN");
    const plain = await jsonPost(`${base}/campaigns`, { title: "Plain", city: "nyc", payoutRail: "stripe_connect_usd" });
    expect(plain.status).toBe(201);
    const lookalike = await jsonPost(`${base}/campaigns`, { title: "Lookalike", city: "nyc", payoutRail: "slopcashback_rewards" });
    expect(lookalike.status).toBe(201);
    const missing = await jsonPost(`${base}/campaigns`, { title: "Missing", city: "nyc" });
    expect(missing.status).toBe(201);
  });
});
