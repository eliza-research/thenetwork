import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;
let base: string;

beforeAll(async () => {
  mock = await startMockServices({ port: 0, seed: 77 });
  base = mock.url;
});
afterAll(async () => {
  await mock.stop(true);
});
beforeEach(async () => {
  await fetch(`${base}/_mock/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seed: 77 }),
  });
});

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function fundedProposalId(): Promise<string> {
  const cohort = await post("/mock/corp/sponsorship/cohorts", {
    k: 32,
    city: "nyc",
    category: "ai_builders",
    summary: "32 verified AI builders in SoHo",
    tags: ["ai", "builders"],
  });
  expect(cohort.status).toBe(201);
  const proposal = await post("/mock/corp/sponsorship/proposals", {
    cohortId: cohort.json.cohort.id,
    sponsorName: "Acme Cloud",
    eventName: "SoHo Builders Salon",
    amountCents: 250_000,
  });
  expect(proposal.status).toBe(201);
  const proposalId = proposal.json.proposal.id as string;
  const counter = await post(`/mock/corp/sponsorship/proposals/${proposalId}/messages`, {
    from: "sponsor",
    kind: "counter_offer",
    amountCents: 200_000,
    text: "We can do $2,000 for the salon.",
  });
  expect(counter.status).toBe(200);
  const accept = await post(`/mock/corp/sponsorship/proposals/${proposalId}/messages`, {
    from: "agent",
    kind: "accept",
    text: "Accepted at $2,000.",
  });
  expect(accept.status).toBe(200);
  const escrow = await post(`/mock/corp/sponsorship/proposals/${proposalId}/escrow`, {
    amountCents: 220_000,
  });
  expect(escrow.status).toBe(201);
  expect(escrow.json.proposal.escrowStatus).toBe("funded");
  return proposalId;
}

async function submitProof(proposalId: string, attendanceCount: number, mediaHashes: string[]) {
  return post(`/mock/corp/sponsorship/proposals/${proposalId}/proof`, {
    attendanceCount,
    mediaHashes,
  });
}

describe("corp sponsorship proof resubmit", () => {
  it("verifies the first fulfillment proof", async () => {
    const proposalId = await fundedProposalId();
    const proof = await submitProof(proposalId, 34, ["sha256_salon_photo_01"]);
    expect(proof.status).toBe(200);
    expect(proof.json.proposal.status).toBe("fulfilled");
    expect(proof.json.proposal.proofVerified).toBe(true);
    expect(proof.json.proposal.proof.attendanceCount).toBe(34);
  });

  it("rejects a second proof and keeps the verified proof", async () => {
    const proposalId = await fundedProposalId();
    const first = await submitProof(proposalId, 34, ["sha256_salon_photo_01"]);
    expect(first.status).toBe(200);
    const second = await submitProof(proposalId, 99, ["sha256_salon_photo_02"]);
    expect(second.status).toBe(409);
    expect(second.json.code).toBe("PROOF_ALREADY_VERIFIED");
    const release = await post(`/mock/corp/sponsorship/proposals/${proposalId}/release`, {});
    expect(release.status).toBe(200);
    expect(release.json.proposal.proof.attendanceCount).toBe(34);
    expect(release.json.proposal.proof.mediaHashes).toEqual(["sha256_salon_photo_01"]);
  });

  it("still settles release after the first proof", async () => {
    const proposalId = await fundedProposalId();
    const proof = await submitProof(proposalId, 34, ["sha256_salon_photo_01"]);
    expect(proof.status).toBe(200);
    const release = await post(`/mock/corp/sponsorship/proposals/${proposalId}/release`, {});
    expect(release.status).toBe(200);
    expect(release.json.proposal.status).toBe("paid");
    expect(release.json.proposal.escrowStatus).toBe("released");
    expect(release.json.proposal.payoutReleasedCents).toBe(200_000);
    expect(release.json.proposal.refundCents).toBe(20_000);
  });
});
