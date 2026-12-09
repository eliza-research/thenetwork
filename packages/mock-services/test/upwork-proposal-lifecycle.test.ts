import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("upwork proposal lifecycle", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses invalid proposal transitions and a second milestone payment", async () => {
    const post = (path: string, body?: Record<string, unknown>) =>
      fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
    const propose = async (jobId: string) => {
      const res = await post("/exchange/upwork/proposals", { jobId, freelancerName: "Alex", bidCents: 60_000 });
      return { res, body: (await res.json()) as { proposal?: { id: string }; error?: string } };
    };

    const withdrawn = await propose("upw_nyc_01");
    expect(withdrawn.res.status).toBe(201);
    const withdrawnId = withdrawn.body.proposal!.id;
    expect((await post(`/exchange/upwork/proposals/${withdrawnId}/withdraw`)).status).toBe(200);
    const payWithdrawn = await post(`/exchange/upwork/proposals/${withdrawnId}/milestone`);
    expect(payWithdrawn.status).toBe(409);
    expect(((await payWithdrawn.json()) as { error: string }).error).toBe("invalid_proposal_transition");

    const paid = await propose("upw_nyc_01");
    const paidId = paid.body.proposal!.id;
    expect((await post(`/exchange/upwork/proposals/${paidId}/milestone`)).status).toBe(409);
    expect((await post(`/exchange/upwork/proposals/${paidId}/award`)).status).toBe(200);
    expect((await post(`/exchange/upwork/proposals/${paidId}/milestone`)).status).toBe(200);
    expect((await post(`/exchange/upwork/proposals/${paidId}/milestone`)).status).toBe(409);
    expect((await post(`/exchange/upwork/proposals/${paidId}/award`)).status).toBe(409);

    const late = await propose("upw_nyc_01");
    expect(late.res.status).toBe(409);
    expect(late.body.error).toBe("job_not_open");
  });
});
