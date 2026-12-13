import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("upwork ids and pagination", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("trims ids, normalises budgetType and floors pagination", async () => {
    const created = (await (await post("/exchange/upwork/jobs", { title: " Gig ", budgetType: " Hourly ", budgetCents: 12345.6, skills: [" ts ", "ts", ""] })).json()) as { job: { id: string; title: string; budgetType: string; budgetCents: number; skills: string[] } };
    expect(created.job.title).toBe("Gig");
    expect(created.job.budgetType).toBe("hourly");
    expect(created.job.budgetCents).toBe(12346);
    expect(created.job.skills).toEqual(["ts"]);
    const list = (await (await fetch(`${mock.url}/exchange/upwork/jobs?limit=1.9&page=1.9`)).json()) as { jobs: unknown[]; page: number };
    expect(list.page).toBe(1);
    expect(list.jobs).toHaveLength(1);
    const proposal = await post("/exchange/upwork/proposals", { jobId: ` ${created.job.id} `, freelancerName: " Maya ", bidCents: 5000.4 });
    expect(proposal.status).toBe(201);
    const p = (await proposal.json()) as { proposal: { id: string; freelancerName: string; bidCents: number } };
    expect(p.proposal.freelancerName).toBe("Maya");
    expect(p.proposal.bidCents).toBe(5000);
    const award = await post(`/exchange/upwork/proposals/${encodeURIComponent(` ${p.proposal.id} `)}/award`, {});
    expect(award.status).toBe(200);
  });
});
