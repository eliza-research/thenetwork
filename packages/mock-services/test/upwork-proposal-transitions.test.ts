import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe('Upwork proposal actions follow the contract state machine (spec/peonGig.md, "Story: Match verified adults to paid short-term gigs safely" / "Every gig states a paid rate within unit bounds and a valid slot count"; emulators/manifest.json service upwork; issue #2757)', () => {
  let mock: MockServicesServer;
  let sink: HttpServer;
  const events: Array<Record<string, any>> = [];

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
    sink = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const rawBody = await req.text();
        try {
          events.push(JSON.parse(rawBody) as Record<string, any>);
        } catch {
          events.push({ rawBody });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const register = await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service: "upwork",
        url: `${sink.url.toString().replace(/\/$/, "")}/wh/upwork`,
        secret: "test-secret",
        events: ["*"],
      }),
    });
    expect(register.ok).toBe(true);
  });

  afterAll(async () => {
    await mock.stop(true);
    await sink.stop(true);
  });

  async function post(path: string, body: unknown = {}) {
    const res = await fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  async function proposalStatus(jobId: string, proposalId: string) {
    const res = await fetch(`${mock.url}/exchange/upwork/proposals?jobId=${jobId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { proposals: Array<{ id: string; status: string }> };
    return body.proposals.find((p) => p.id === proposalId)?.status;
  }

  async function jobIsOpen(jobId: string) {
    const res = await fetch(`${mock.url}/exchange/upwork/jobs?limit=50`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobs: Array<{ id: string; status: string }> };
    return body.jobs.some((j) => j.id === jobId && j.status === "open");
  }

  function contractEvents() {
    return events.filter(
      (e) => e.type === "contract.awarded" || e.type === "contract.milestone_paid",
    );
  }

  it("refuses a milestone before award, an award after withdraw, and a second award", async () => {
    const jobRes = await post("/exchange/upwork/jobs", { title: "State machine job" });
    expect(jobRes.status).toBe(201);
    const jobId = jobRes.body.job.id as string;

    const makeProposal = async (name: string) => {
      const res = await post("/exchange/upwork/proposals", {
        jobId,
        freelancerName: name,
        coverLetter: "hi",
        bidCents: 5000,
      });
      expect(res.status).toBe(201);
      return res.body.proposal.id as string;
    };
    const winner = await makeProposal("Winner");
    const withdrawn = await makeProposal("Withdrawn");
    const runnerUp = await makeProposal("Runner Up");

    const earlyMilestone = await post(`/exchange/upwork/proposals/${winner}/milestone`);
    expect(earlyMilestone.status).toBe(409);
    expect(earlyMilestone.body.error).toBe("invalid_proposal_transition");
    expect(await proposalStatus(jobId, winner)).toBe("submitted");
    expect(await jobIsOpen(jobId)).toBe(true);
    expect(contractEvents()).toEqual([]);

    expect((await post(`/exchange/upwork/proposals/${withdrawn}/withdraw`)).status).toBe(200);
    const awardWithdrawn = await post(`/exchange/upwork/proposals/${withdrawn}/award`);
    expect(awardWithdrawn.status).toBe(409);
    expect(awardWithdrawn.body.error).toBe("invalid_proposal_transition");
    expect(await proposalStatus(jobId, withdrawn)).toBe("withdrawn");
    expect(await jobIsOpen(jobId)).toBe(true);
    expect(contractEvents()).toEqual([]);

    expect((await post(`/exchange/upwork/proposals/${winner}/award`)).status).toBe(200);
    expect(contractEvents().map((e) => e.type)).toEqual(["contract.awarded"]);

    const secondAward = await post(`/exchange/upwork/proposals/${runnerUp}/award`);
    expect(secondAward.status).toBe(409);
    expect(secondAward.body.error).toBe("job_not_open");
    expect(await proposalStatus(jobId, runnerUp)).toBe("submitted");
    expect((await post(`/exchange/upwork/proposals/${winner}/withdraw`)).status).toBe(409);
    expect(await proposalStatus(jobId, winner)).toBe("awarded");
    expect(contractEvents().map((e) => e.type)).toEqual(["contract.awarded"]);

    expect((await post(`/exchange/upwork/proposals/${winner}/milestone`)).status).toBe(200);
    expect(await proposalStatus(jobId, winner)).toBe("milestone_paid");
    expect(contractEvents().map((e) => e.type)).toEqual([
      "contract.awarded",
      "contract.milestone_paid",
    ]);

    expect((await post(`/exchange/upwork/proposals/${winner}/milestone`)).status).toBe(409);
    expect((await post(`/exchange/upwork/proposals/${winner}/withdraw`)).status).toBe(409);
    expect(await proposalStatus(jobId, winner)).toBe("milestone_paid");
    expect(contractEvents().map((e) => e.type)).toEqual([
      "contract.awarded",
      "contract.milestone_paid",
    ]);
  });
});
