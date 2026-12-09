import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp sponsorship fractional-cent amounts", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("rejects counter-offer and accept amounts that round to zero cents", async () => {
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const base = "/mock/corp/sponsorship";

    const cohort = await post(`${base}/cohorts`, { k: 32, city: "nyc", category: "ai_builders" });
    expect(cohort.status).toBe(201);
    const cohortId = String((cohort.json.cohort as Record<string, unknown>).id);

    const created = await post(`${base}/proposals`, {
      cohortId,
      sponsorName: "Acme Cloud",
      eventName: "Salon",
      amountCents: 250_000,
    });
    expect(created.status).toBe(201);
    const proposalId = String((created.json.proposal as Record<string, unknown>).id);

    const counter = await post(`${base}/proposals/${proposalId}/messages`, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 0.4,
    });
    expect(counter.status).toBe(400);
    expect(counter.json.code).toBe("INVALID_AMOUNT");

    const accept = await post(`${base}/proposals/${proposalId}/messages`, {
      from: "agent",
      kind: "accept",
      amountCents: 0.4,
    });
    expect(accept.status).toBe(400);
    expect(accept.json.code).toBe("INVALID_AMOUNT");

    const list = await fetch(`${mock.url}${base}/proposals`);
    const listJson = (await list.json()) as Record<string, unknown>;
    const proposal = (listJson.proposals as Record<string, unknown>[])[0]!;
    expect(proposal.status).toBe("proposed");
    expect(proposal.negotiatedAmountCents).toBe(250_000);
  });
});
