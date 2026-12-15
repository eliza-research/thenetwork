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

async function createProposal() {
  const res = await fetch(`${base}/mock/corp/treasury/assembly/proposals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Age gate check" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as any).proposal.id as string;
}

async function vote(proposalId: string, body: Record<string, unknown>) {
  const res = await fetch(`${base}/mock/corp/treasury/assembly/proposals/${proposalId}/vote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("corp treasury assembly vote age gate", () => {
  it("refuses a vote whose memberAge is the string \"12\", not an adult default", async () => {
    const id = await createProposal();
    const res = await vote(id, { memberId: "m-string-age", memberAge: "12", choice: "yes" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_VOTE_PROHIBITED");
  });

  it("refuses a vote whose memberAge is null", async () => {
    const id = await createProposal();
    const res = await vote(id, { memberId: "m-null-age", memberAge: null, choice: "yes" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_VOTE_PROHIBITED");
  });

  it("refuses a vote flagged isMinor in a non-boolean spelling", async () => {
    const id = await createProposal();
    const res = await vote(id, { memberId: "m-flagged", isMinor: "true", choice: "yes" });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("MINOR_VOTE_PROHIBITED");
  });

  it("does not count a refused vote, and still accepts an adult vote", async () => {
    const id = await createProposal();
    const refused = await vote(id, { memberId: "m-string-age", memberAge: "12", choice: "yes" });
    expect(refused.status).toBe(403);
    const accepted = await vote(id, { memberId: "m-adult", memberAge: 30, isMinor: false, choice: "yes" });
    expect(accepted.status).toBe(200);
    expect(accepted.json.proposal.yesWeightBps).toBe(10);
    expect(Object.keys(accepted.json.proposal.votesByMember)).toEqual(["m-adult"]);
  });
});
