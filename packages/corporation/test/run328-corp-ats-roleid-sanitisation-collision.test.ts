import { describe, expect, test } from "vitest";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

describe("corp-ats-roleid-sanitisation-collision", () => {
  test("corp-ats-roleid-sanitisation-collision", async () => {
    const job = (id: string) => ({ id, title: "Senior Backend Postgres Engineer", location: { name: "New York, NY" }, absolute_url: "https://boards.greenhouse.io/acme/jobs/1", content: "Build Postgres and TypeScript microservices in NYC. $210k - $250k." }); const adapter = new SanctionedAtsIntakeAdapter({ clock: { now: () => Date.UTC(2026, 11, 1) }, fetchImpl: async () => new Response(JSON.stringify({ jobs: [job("a/b"), job("a_b")] }), { headers: { "content-type": "application/json" } }) } as never); const res = await adapter.syncBoard({ system: "greenhouse", slug: "acme", companyName: "Acme Corp", city: "nyc" } as never); expect(res.ok).toBe(true); if (res.ok) expect(new Set(res.roles.map((r) => r.roleId)).size).toBe(2);
    const job2 = { id: "gh_901", title: "Senior Backend Postgres Engineer", location: { name: "New York, NY" }, absolute_url: "https://boards.greenhouse.io/acme/jobs/gh_901", content: "Build Postgres and TypeScript microservices in NYC. $210k - $250k." }; const adapter2 = new SanctionedAtsIntakeAdapter({ clock: { now: () => Date.UTC(2026, 11, 1) }, fetchImpl: async () => new Response(JSON.stringify({ jobs: [job2, job2] }), { headers: { "content-type": "application/json" } }) } as never); const res2 = await adapter2.syncBoard({ system: "greenhouse", slug: "acme", companyName: "Acme Corp", city: "nyc" } as never); expect(res2.ok).toBe(true); if (res2.ok) expect(res2.roles).toHaveLength(1);
  });
});
