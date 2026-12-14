import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createServer, type CorporationOverview, type ObservatoryServer } from "../src/server.ts";

const T = 60_000;
const ADMIN_TOKEN = "corp-admin-token-0123456789abcdef012345";
const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };

let obs: ObservatoryServer;
let base: string;
let dir: string;

const postJson = (path: string, body: unknown) =>
  fetch(base + path, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const overview = async () =>
  (await (await fetch(base + "/api/corporation/overview", { headers: auth })).json()) as CorporationOverview;

const bill = () => postJson("/api/corporation/hiring/employers/billing", {
  employerId: "emp_acme",
  employerName: "Acme Labs",
  kind: "BillingFlatSaas",
  amountCents: 49_900,
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "obs-corp-billing-mau-"));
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

describe("ntwrk.work employer billing on the live corporation", () => {
  test("a booked SaaS invoice keeps the treasury's active MAU", async () => {
    const cycle = await postJson("/api/corporation/cycle", { activeMau: 40_000 });
    expect(cycle.status).toBe(200);
    expect((await overview()).domains.treasury.activeMau).toBe(40_000);

    const billing = await bill();
    expect(billing.status).toBe(201);
    const body = (await billing.json()) as { ok: boolean; invoice: { treasuryBooked: boolean } };
    expect(body.invoice.treasuryBooked).toBe(true);

    const after = await overview();
    expect(after.domains.treasury.activeMau).toBe(40_000);
    expect(after.domains.treasury.surplusPerMauCents).toBeLessThan(49_900);
  }, T);

  test("a booked SaaS invoice on a treasury with no active MAU keeps zero", async () => {
    const cycle = await postJson("/api/corporation/cycle", { activeMau: 0 });
    expect(cycle.status).toBe(200);
    expect((await overview()).domains.treasury.activeMau).toBe(0);

    const billing = await bill();
    expect(billing.status).toBe(201);
    expect(((await billing.json()) as { invoice: { treasuryBooked: boolean } }).invoice.treasuryBooked).toBe(true);

    const after = await overview();
    expect(after.domains.treasury.activeMau).toBe(0);
    expect(after.domains.treasury.surplusPerMauCents).toBe(0);
  }, T);
});
