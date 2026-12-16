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

describe("corp treasury assembly vote for a prototype-named member", () => {
  it("records the first vote and still refuses the second", async () => {
    const created = await post("/mock/corp/treasury/assembly/proposals", {
      title: "Prototype member vote",
    });
    expect(created.status).toBe(201);
    const id = created.json.proposal.id;

    for (const memberId of ["constructor", "__proto__"]) {
      const vote = await post(`/mock/corp/treasury/assembly/proposals/${id}/vote`, {
        memberId,
        choice: "yes",
        weightBps: 10,
      });
      expect(vote.status).toBe(200);
      expect(vote.json.proposal.votesByMember[memberId].choice).toBe("yes");

      const again = await post(`/mock/corp/treasury/assembly/proposals/${id}/vote`, {
        memberId,
        choice: "no",
        weightBps: 10,
      });
      expect(again.status).toBe(409);
      expect(again.json.code).toBe("ALREADY_VOTED");
    }

    const listed = await fetch(`${base}/mock/corp/treasury/assembly/proposals`);
    const json = (await listed.json()) as any;
    const proposal = json.proposals.find((p: any) => p.id === id);
    expect(proposal.yesWeightBps).toBe(20);
    expect(proposal.noWeightBps).toBe(0);
    expect(Object.keys(proposal.votesByMember).sort()).toEqual(["__proto__", "constructor"]);
  });
});
