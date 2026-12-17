import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

async function jsonPost(url: string, body: Record<string, unknown>) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("corp missions vesting regression", () => {
  let mock: MockServicesServer;
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 65 });
  });
  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses to un-vest a tier-4 proof on a later lower evaluation", async () => {
    const base = `${mock.url}/mock/corp/missions`;
    const submitted = await jsonPost(`${base}/proofs`, {
      promoterId: "promo_vest",
      promoterAge: 30,
      qrCode: "QR_VEST_1",
      nonce: "NONCE_VEST_1",
      mediaHash: "HASH_VEST_1",
    });
    expect(submitted.status).toBe(201);
    const proofId = String((submitted.json.proof as Record<string, unknown>).id);

    const d30 = await jsonPost(`${base}/proofs/${proofId}/vest`, { retained: true, retentionDays: 30 });
    expect(d30.status).toBe(200);
    expect((d30.json.proof as Record<string, unknown>).currentTier).toBe(4);
    expect((d30.json.proof as Record<string, unknown>).vestedCents).toBe(3000);

    const regressed = await jsonPost(`${base}/proofs/${proofId}/vest`, { retained: true, retentionDays: 0 });
    expect(regressed.status).toBe(409);
    expect(regressed.json.code).toBe("VESTING_REGRESSION");

    const notRetained = await jsonPost(`${base}/proofs/${proofId}/vest`, { retained: false, retentionDays: 30 });
    expect(notRetained.status).toBe(409);

    const after = await fetch(`${base}/proofs/${proofId}`);
    const afterJson = (await after.json()) as { proof: Record<string, unknown> };
    expect(afterJson.proof.currentTier).toBe(4);
    expect(afterJson.proof.vestedCents).toBe(3000);
    expect(afterJson.proof.status).toBe("vested_t4");
  });
});
