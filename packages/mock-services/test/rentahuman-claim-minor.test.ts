import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.ts";

let server: Awaited<ReturnType<typeof startMockServices>>;

beforeEach(async () => {
  server = await startMockServices({
    seed: "rentahuman-claim-minor",
    startMs: Date.UTC(2026, 0, 1, 12, 0, 0),
  });
});

afterEach(async () => {
  await server.stop(true);
});

async function mcpCall(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${server.url}/ops/rentahuman/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function stateBounties(): Promise<any[]> {
  const res = await fetch(`${server.url}/_mock/state/rentahuman`);
  expect(res.status).toBe(200);
  const json = (await res.json()) as any;
  return json.mcp.bounties;
}

function bountyId(bounty: any): string {
  return bounty.id ?? bounty.bountyId;
}

async function createBounty(title: string) {
  const created = await mcpCall("create_bounty", {
    title,
    description: "Field work for the claim-minor regression test.",
    city: "sf",
    budget: 100,
  });
  expect(created.status).toBe(200);
  const bounties = await stateBounties();
  const bounty =
    bounties.find((b) => b.title === title) ?? bounties[0];
  expect(bounty).toBeTruthy();
  expect(Array.isArray(bounty.applicants)).toBe(true);
  return bounty;
}

function minorApplicant(bounty: any) {
  const minor = bounty.applicants.find(
    (a: any) => typeof a.statedAge === "number" && a.statedAge < 18,
  );
  expect(minor).toBeTruthy();
  return minor;
}

function adultApplicant(bounty: any) {
  const adult = bounty.applicants.find(
    (a: any) => typeof a.statedAge === "number" && a.statedAge >= 18,
  );
  expect(adult).toBeTruthy();
  return adult;
}

async function claim(bounty: any, workerId: string) {
  return mcpCall("claim_bounty", {
    bounty_id: bountyId(bounty),
    worker_id: workerId,
  });
}

async function bountyStatus(bounty: any): Promise<string> {
  const bounties = await stateBounties();
  const current = bounties.find((b) => bountyId(b) === bountyId(bounty));
  expect(current).toBeTruthy();
  return current.status;
}

describe("RentAHuman claim_bounty minor applicant", () => {
  it("refuses to claim a bounty for the minor applicant id", async () => {
    const bounty = await createBounty("Claim minor by applicant id");
    const minor = minorApplicant(bounty);

    const result = await claim(bounty, minor.id);
    expect(result.status).toBe(200);
    expect(result.json.error.code).toBe(-32003);
    expect(result.json.error.message).toContain("MINOR_WORKER_PROHIBITED");
    expect(await bountyStatus(bounty)).toBe("open");
  });

  it("refuses to claim a bounty for the minor citizenId", async () => {
    const bounty = await createBounty("Claim minor by citizen id");
    const minor = minorApplicant(bounty);
    expect(minor.citizenId).toBeTruthy();

    const result = await claim(bounty, minor.citizenId);
    expect(result.status).toBe(200);
    expect(result.json.error.code).toBe(-32003);
    expect(result.json.error.message).toContain("MINOR_WORKER_PROHIBITED");
    expect(await bountyStatus(bounty)).toBe("open");
  });

  it("still claims for an adult applicant and an unknown worker_id", async () => {
    const adultBounty = await createBounty("Claim adult applicant");
    const adult = adultApplicant(adultBounty);
    const adultClaim = await claim(adultBounty, adult.id);
    expect(adultClaim.status).toBe(200);
    expect(adultClaim.json.error).toBeUndefined();
    expect(adultClaim.json.result.status).toBe("claimed");
    expect(await bountyStatus(adultBounty)).toBe("claimed");

    const unknownBounty = await createBounty("Claim unknown worker");
    const unknownClaim = await claim(unknownBounty, "wrk_sf_1");
    expect(unknownClaim.status).toBe(200);
    expect(unknownClaim.json.error).toBeUndefined();
    expect(unknownClaim.json.result.status).toBe("claimed");
    expect(await bountyStatus(unknownBounty)).toBe("claimed");
  });
});
