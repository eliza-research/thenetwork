import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("rentahuman bounty lifecycle guards", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);
  let rpcId = 0;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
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

  async function callTool(name: string, args: Record<string, unknown>) {
    rpcId += 1;
    const res = await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    return (await res.json()) as {
      result?: { bounty_id: string; status: string; worker_id?: string; proof_url?: string };
      error?: { code: number; message: string };
    };
  }

  async function createBounty(): Promise<string> {
    const created = await callTool("create_bounty", { title: "Flyer run", total_escrow_usd: 100 });
    expect(created.error).toBeUndefined();
    return created.result!.bounty_id;
  }

  it("refuses approve_proof and submit_proof before the bounty is claimed", async () => {
    const bountyId = await createBounty();

    const approved = await callTool("approve_proof", { bounty_id: bountyId });
    expect(approved.error?.code).toBe(-32009);

    const proof = await callTool("submit_proof", { bounty_id: bountyId, proof_url: "https://example.com/p.jpg" });
    expect(proof.error?.code).toBe(-32009);

    const claimed = await callTool("claim_bounty", { bounty_id: bountyId, worker_id: "wrk_1" });
    expect(claimed.result?.status).toBe("claimed");

    const approvedEarly = await callTool("approve_proof", { bounty_id: bountyId });
    expect(approvedEarly.error?.code).toBe(-32009);
  });

  it("refuses a second claim and any transition out of approved", async () => {
    const bountyId = await createBounty();

    expect((await callTool("claim_bounty", { bounty_id: bountyId, worker_id: "wrk_1" })).result?.status).toBe("claimed");
    const secondClaim = await callTool("claim_bounty", { bounty_id: bountyId, worker_id: "wrk_2" });
    expect(secondClaim.error?.code).toBe(-32009);

    expect(
      (await callTool("submit_proof", { bounty_id: bountyId, proof_url: "https://example.com/p.jpg" })).result?.status,
    ).toBe("proof_submitted");
    expect((await callTool("approve_proof", { bounty_id: bountyId })).result?.status).toBe("approved");

    for (const name of ["claim_bounty", "submit_proof", "approve_proof"]) {
      const res = await callTool(name, { bounty_id: bountyId, worker_id: "wrk_3", proof_url: "https://example.com/q.jpg" });
      expect(res.error?.code, name).toBe(-32009);
    }

    const state = (await (await fetch(`${mock.url}/_mock/state/rentahuman`)).json()) as {
      mcp: { bounties: Array<{ bountyId: string; status: string; hiredApplicantId?: string; proofUrls: string[] }> };
    };
    const bounty = state.mcp.bounties.find((b) => b.bountyId === bountyId);
    expect(bounty?.status).toBe("approved");
    expect(bounty?.hiredApplicantId).toBe("wrk_1");
    expect(bounty?.proofUrls).toEqual(["https://example.com/p.jpg"]);
  });
});
