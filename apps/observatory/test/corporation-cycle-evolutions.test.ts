import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createServer, type CorporationOverview, type ObservatoryServer } from "../src/server.ts";

const T = 120_000;
const ADMIN_TOKEN = "corp-admin-token-0123456789abcdef012345";
const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };

let obs: ObservatoryServer;
let base: string;
let dir: string;

const cycle = async (body: Record<string, unknown> = {}) => {
  const res = await fetch(base + "/api/corporation/cycle", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { overview: CorporationOverview }).overview;
};

const pendingIds = (o: CorporationOverview) =>
  o.domains.selfEvolution.tier2PendingSignOff.map((p) => p.proposalId);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "obs-corp-cycle-evo-"));
  obs = await createServer({
    port: 0,
    development: false,
    tokens: `admin@*:${ADMIN_TOKEN}`,
    audit: { dir: join(dir, "audit") },
    lab: { dir: join(dir, "lab") },
    game: { seed: 3, personas: 20, days: 5, engine: "engine-v1", network: "stub", city: "nyc" },
    peopleUrl: false,
    staffRolesUrl: false,
    mockServicesUrl: false,
  });
  base = obs.url;
}, T);

afterEach(async () => {
  await obs?.stop();
  await rm(dir, { recursive: true, force: true });
});

describe("corporation day cycle self-evolution proposals", () => {
  test("a cycle that asks for a Tier-2 proposal adds it for sign-off", async () => {
    const before = await cycle({ includeTier2Proposal: false });
    expect(before.domains.selfEvolution.tier1Proposals).toBe(2);
    const after = await cycle({ includeTier2Proposal: true });
    expect(pendingIds(after)).toContain(`evo_t2_day_${after.dayCount}`);
    expect(after.domains.selfEvolution.tier2Proposals).toBe(before.domains.selfEvolution.tier2Proposals + 1);
  }, T);

  test("every cycle day adds its Tier-1 proposal", async () => {
    const start = (await cycle({ includeTier2Proposal: false })).domains.selfEvolution.tier1Proposals;
    let last = start;
    for (let day = 2; day <= 16; day += 1) {
      last = (await cycle({ includeTier2Proposal: false })).domains.selfEvolution.tier1Proposals;
    }
    expect(last - start).toBe(15);
  }, T);
});
