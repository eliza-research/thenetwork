import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("corp demand-exchange outcomes", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("records at most one outcome per delivered commercial fill", async () => {
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const base = "/mock/corp/demand-exchange";

    const adm = await post(`${base}/admissions`, { slotKey: "coffee_soho", expectedUtility: 84 });
    expect(adm.status).toBe(201);
    const admissionId = String((adm.json.admission as Record<string, unknown>).id);

    const fill = await post(`${base}/fills`, {
      admissionId,
      sponsorId: "sp_replay",
      memberId: "m_adult",
      holdoutBucket: 42,
      bidCents: 250,
    });
    expect(fill.status).toBe(201);
    const fillId = String((fill.json.fill as Record<string, unknown>).id);
    expect((fill.json.fill as Record<string, unknown>).outcome).toBe("commercial_filled");

    const first = await post(`${base}/outcomes`, {
      fillId,
      actualUtility: 82,
      satisfactionRate: 0.95,
      disputed: false,
    });
    expect(first.status).toBe(201);
    expect((first.json.sponsorHealth as Record<string, unknown>).totalOutcomes).toBe(1);

    const replay = await post(`${base}/outcomes`, {
      fillId,
      actualUtility: 82,
      satisfactionRate: 0.95,
      disputed: false,
    });
    expect(replay.status).toBe(409);
    expect(replay.json.code).toBe("OUTCOME_ALREADY_RECORDED");

    const sponsorRes = await fetch(`${mock.url}${base}/sponsors/sp_replay`);
    const sponsor = (await sponsorRes.json()) as Record<string, unknown>;
    expect((sponsor.sponsorHealth as Record<string, unknown>).totalOutcomes).toBe(1);

    const holdoutAdm = await post(`${base}/admissions`, { slotKey: "coffee_soho_holdout", expectedUtility: 84 });
    expect(holdoutAdm.status).toBe(201);
    const holdoutAdmissionId = String((holdoutAdm.json.admission as Record<string, unknown>).id);
    const holdoutFill = await post(`${base}/fills`, {
      admissionId: holdoutAdmissionId,
      sponsorId: "sp_holdout",
      memberId: "m_hold",
      holdoutBucket: 4,
      bidCents: 250,
    });
    expect(holdoutFill.status).toBe(201);
    const holdoutFillId = String((holdoutFill.json.fill as Record<string, unknown>).id);
    expect((holdoutFill.json.fill as Record<string, unknown>).outcome).toBe("holdout_organic");

    const holdoutOutcome = await post(`${base}/outcomes`, {
      fillId: holdoutFillId,
      actualUtility: 40,
      satisfactionRate: 0.1,
      disputed: true,
    });
    expect(holdoutOutcome.status).toBe(409);
    expect(holdoutOutcome.json.code).toBe("FILL_NOT_DELIVERED");

    const holdoutSponsor = await fetch(`${mock.url}${base}/sponsors/sp_holdout`);
    expect(holdoutSponsor.status).toBe(404);

    const secondAdm = await post(`${base}/admissions`, { slotKey: "coffee_soho_2", expectedUtility: 84 });
    expect(secondAdm.status).toBe(201);
    const secondAdmissionId = String((secondAdm.json.admission as Record<string, unknown>).id);
    const secondFill = await post(`${base}/fills`, {
      admissionId: secondAdmissionId,
      sponsorId: "sp_replay",
      memberId: "m_adult_2",
      holdoutBucket: 50,
      bidCents: 250,
    });
    expect(secondFill.status).toBe(201);
    const secondFillId = String((secondFill.json.fill as Record<string, unknown>).id);
    const secondOutcome = await post(`${base}/outcomes`, {
      fillId: secondFillId,
      actualUtility: 80,
      satisfactionRate: 0.9,
      disputed: false,
    });
    expect(secondOutcome.status).toBe(201);
    expect((secondOutcome.json.sponsorHealth as Record<string, unknown>).totalOutcomes).toBe(2);
  });
});
