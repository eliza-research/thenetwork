import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp-missions proof campaign validation", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop(true);
  });

  it("rejects a proof for an unknown campaignId without burning its artifacts", async () => {
    const mock = await startMockServices({ seed: 7 });
    servers.push(mock);
    const base = `${mock.url}/mock/corp/missions`;
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const campaign = await post("/campaigns", {
      title: "Poster Drop",
      tier2_d7_cents: 400,
      tier3_d14_cents: 800,
      tier4_d30_cents: 1200,
    });
    expect(campaign.status).toBe(201);
    const campaignId = String((campaign.json.campaign as Record<string, unknown>).id);

    const artifacts = { qrCode: "QR-UNKNOWN-1", nonce: "NONCE-UNKNOWN-1", mediaHash: "HASH-UNKNOWN-1" };
    const bogus = await post("/proofs", {
      campaignId: "msn_cmp_does_not_exist",
      ...artifacts,
      tier2_d7_cents: 999_999,
      tier3_d14_cents: 999_999,
      tier4_d30_cents: 999_999,
    });
    expect(bogus.status).toBe(404);
    expect(bogus.json.code).toBe("CAMPAIGN_NOT_FOUND");

    const retry = await post("/proofs", { campaignId, ...artifacts });
    expect(retry.status).toBe(201);
    const proof = retry.json.proof as Record<string, unknown>;
    expect(proof.campaignId).toBe(campaignId);
    expect(proof.tier2_d7_cents).toBe(400);
    expect(proof.tier4_d30_cents).toBe(1200);
  });
});
