import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("corp idempotency replay snapshot", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("replays the original response, not later mutations of the same record", async () => {
    const post = async (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown>, headers: res.headers };
    };
    const base = "/mock/corp/sponsorship";

    const cohort = await post(`${base}/cohorts`, { k: 32, city: "nyc", category: "ai_builders" });
    expect(cohort.status).toBe(201);
    const cohortId = String((cohort.json.cohort as Record<string, unknown>).id);

    const createBody = { cohortId, sponsorName: "Acme Cloud", eventName: "Salon", amountCents: 250_000 };
    const created = await post(`${base}/proposals`, createBody, { "idempotency-key": "replay-key-1" });
    expect(created.status).toBe(201);
    const proposal = created.json.proposal as Record<string, unknown>;
    expect(proposal.status).toBe("proposed");
    expect(proposal.negotiatedAmountCents).toBe(250_000);
    expect((proposal.messages as unknown[]).length).toBe(1);

    const counter = await post(`${base}/proposals/${String(proposal.id)}/messages`, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 200_000,
    });
    expect(counter.status).toBe(200);
    expect((counter.json.proposal as Record<string, unknown>).status).toBe("countered");

    const replay = await post(`${base}/proposals`, createBody, { "idempotency-key": "replay-key-1" });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("x-idempotent-replayed")).toBe("true");
    const replayed = replay.json.proposal as Record<string, unknown>;
    expect(replayed.id).toBe(proposal.id);
    expect(replayed.status).toBe("proposed");
    expect(replayed.negotiatedAmountCents).toBe(250_000);
    expect((replayed.messages as unknown[]).length).toBe(1);
  });
});
