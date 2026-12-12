import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp treasury recipient and voter age range", () => {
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

  async function submitTransfer(body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/mock/corp/treasury/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function createProposal() {
    const res = await fetch(`${mock.url}/mock/corp/treasury/assembly/proposals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Age gate probe" }),
    });
    const json = (await res.json()) as { proposal: { id: string } };
    return json.proposal.id;
  }

  async function castVote(proposalId: string, body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/mock/corp/treasury/assembly/proposals/${proposalId}/vote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  const transferBase = {
    recipientId: "r_age",
    amountCents: 100,
  };

  it("rejects a minor payout recipient", async () => {
    const res = await submitTransfer({ ...transferBase, recipientAge: 17 });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_PAYOUT_PROHIBITED");
  });

  it("rejects a minor age sent as a string for a payout", async () => {
    const res = await submitTransfer({ ...transferBase, recipientAge: "15" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_PAYOUT_PROHIBITED");
  });

  it("rejects a payout recipient above the maximum matchable age", async () => {
    const res = await submitTransfer({ ...transferBase, recipientAge: 121 });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_RECIPIENT_AGE");
  });

  it("accepts a payout to the oldest matchable age and a missing age", async () => {
    expect((await submitTransfer({ ...transferBase, recipientAge: 120 })).status).toBe(201);
    expect((await submitTransfer({ ...transferBase, recipientAge: 18 })).status).toBe(201);
    expect((await submitTransfer({ ...transferBase })).status).toBe(201);
  });

  it("rejects a minor voter", async () => {
    const proposalId = await createProposal();
    const res = await castVote(proposalId, { memberId: "v_minor", memberAge: 16, choice: "yes" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_VOTE_PROHIBITED");
  });

  it("rejects a minor voter age sent as a string", async () => {
    const proposalId = await createProposal();
    const res = await castVote(proposalId, { memberId: "v_minor_str", memberAge: "15", choice: "yes" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_VOTE_PROHIBITED");
  });

  it("rejects a voter above the maximum matchable age", async () => {
    const proposalId = await createProposal();
    const res = await castVote(proposalId, { memberId: "v_old", memberAge: 121, choice: "yes" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("INVALID_VOTER_AGE");
  });

  it("accepts a vote from the oldest matchable age and a missing age", async () => {
    const proposalId = await createProposal();
    expect((await castVote(proposalId, { memberId: "v_120", memberAge: 120, choice: "yes" })).status).toBe(200);
    expect((await castVote(proposalId, { memberId: "v_18", memberAge: 18, choice: "yes" })).status).toBe(200);
    expect((await castVote(proposalId, { memberId: "v_noage", choice: "yes" })).status).toBe(200);
  });
});
