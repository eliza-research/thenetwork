import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;
let base: string;

beforeAll(async () => {
  mock = await startMockServices({ port: 0 });
  base = mock.url + "/mock/corp/treasury";
});
afterAll(async () => {
  await mock.stop(true);
});

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("assembly vote choice", () => {
  it("refuses an unrecognized choice instead of counting it as yes", async () => {
    const proposal = await post("/assembly/proposals", { title: "choice guard" });
    expect(proposal.status).toBe(201);
    const id = String(proposal.body.id);
    for (const choice of ["maybe", "against", "yess"]) {
      const vote = await post("/assembly/proposals/" + id + "/vote", {
        memberId: "m-choice",
        memberAge: 30,
        weightBps: 5000,
        choice,
      });
      expect(vote.status).toBe(400);
      expect(vote.body.code).toBe("INVALID_CHOICE");
    }
    const valid = await post("/assembly/proposals/" + id + "/vote", {
      memberId: "m-choice",
      memberAge: 30,
      weightBps: 5000,
      choice: "no",
    });
    expect(valid.status).toBe(200);
    expect(valid.body.yesWeightBps).toBe(0);
    expect(valid.body.noWeightBps).toBe(5000);
  });

  it("still accepts yes and abstain", async () => {
    const proposal = await post("/assembly/proposals", { title: "choice ok" });
    const id = String(proposal.body.id);
    const yes = await post("/assembly/proposals/" + id + "/vote", {
      memberId: "m-yes",
      memberAge: 30,
      weightBps: 4000,
      choice: "yes",
    });
    expect(yes.status).toBe(200);
    const abstain = await post("/assembly/proposals/" + id + "/vote", {
      memberId: "m-abstain",
      memberAge: 30,
      weightBps: 1000,
      choice: "abstain",
    });
    expect(abstain.status).toBe(200);
    expect(abstain.body.abstainWeightBps).toBe(1000);
  });
});
