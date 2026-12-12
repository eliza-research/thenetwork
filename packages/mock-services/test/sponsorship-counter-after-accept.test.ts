import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp sponsorship counter-offer blocked after activation", () => {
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

  async function post(path: string, body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function getProposal(id: string) {
    const res = await fetch(`${mock.url}/mock/corp/sponsorship/proposals/${id}`);
    return (await res.json()) as { proposal: Record<string, unknown> };
  }

  async function acceptedProposal() {
    const cohort = await post("/mock/corp/sponsorship/cohorts", {
      k: 32,
      city: "nyc",
      category: "ai_builders",
      summary: "32 verified adult AI builders in downtown Manhattan",
    });
    expect(cohort.status).toBe(201);
    const cohortId = String((cohort.json.cohort as Record<string, unknown>).id);
    const prop = await post("/mock/corp/sponsorship/proposals", {
      cohortId,
      sponsorName: "Acme Cloud",
      eventName: "SoHo Builders Salon",
      amountCents: 250_000,
    });
    expect(prop.status).toBe(201);
    const proposalId = String((prop.json.proposal as Record<string, unknown>).id);
    const counter = await post(`/mock/corp/sponsorship/proposals/${proposalId}/messages`, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 200_000,
      text: "Can do $2,000 if we get 5-minute demo slot.",
    });
    expect(counter.status).toBe(200);
    expect((counter.json.proposal as Record<string, unknown>).negotiatedAmountCents).toBe(200_000);
    const accept = await post(`/mock/corp/sponsorship/proposals/${proposalId}/messages`, {
      from: "agent",
      kind: "accept",
      text: "Accepted at $2,000.",
    });
    expect(accept.status).toBe(200);
    expect((accept.json.proposal as Record<string, unknown>).status).toBe("accepted");
    return proposalId;
  }

  it("rejects a counter-offer after the proposal is accepted", async () => {
    const proposalId = await acceptedProposal();
    const res = await post(`/mock/corp/sponsorship/proposals/${proposalId}/messages`, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 150_000,
      text: "Actually, $1,500.",
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("COUNTER_OFFER_BLOCKED_AFTER_ACTIVATION");
    const after = await getProposal(proposalId);
    expect(after.proposal.negotiatedAmountCents).toBe(200_000);
    expect(after.proposal.status).toBe("accepted");
  });

  it("rejects an accept at a different amount after the proposal is accepted", async () => {
    const proposalId = await acceptedProposal();
    const res = await post(`/mock/corp/sponsorship/proposals/${proposalId}/messages`, {
      from: "agent",
      kind: "accept",
      amountCents: 180_000,
      text: "Accepted at $1,800 instead.",
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("COUNTER_OFFER_BLOCKED_AFTER_ACTIVATION");
    const after = await getProposal(proposalId);
    expect(after.proposal.negotiatedAmountCents).toBe(200_000);
    expect(after.proposal.status).toBe("accepted");
  });

  it("still allows a plain re-accept and settles at the negotiated amount", async () => {
    const proposalId = await acceptedProposal();
    const again = await post(`/mock/corp/sponsorship/proposals/${proposalId}/messages`, {
      from: "agent",
      kind: "accept",
      text: "Confirmed at $2,000.",
    });
    expect(again.status).toBe(200);
    expect((again.json.proposal as Record<string, unknown>).negotiatedAmountCents).toBe(200_000);
    const escrow = await post(`/mock/corp/sponsorship/proposals/${proposalId}/escrow`, {
      amountCents: 200_000,
    });
    expect(escrow.status).toBe(201);
    const proof = await post(`/mock/corp/sponsorship/proposals/${proposalId}/proof`, {
      attendanceCount: 34,
      mediaHashes: ["sha256_salon_photo_01"],
    });
    expect(proof.status).toBe(200);
    const release = await post(`/mock/corp/sponsorship/proposals/${proposalId}/release`, {});
    expect(release.status).toBe(200);
    const paid = release.json.proposal as Record<string, unknown>;
    expect(paid.status).toBe("paid");
    expect(paid.payoutReleasedCents).toBe(200_000);
  });
});
