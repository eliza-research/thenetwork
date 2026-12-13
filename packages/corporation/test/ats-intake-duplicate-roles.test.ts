import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

describe("ATS intake duplicate roles", () => {
  test("a repeated job syncs once and NaN maxResults still syncs", async () => {
    const job = {
      id: "gh_901",
      title: "Senior Backend Postgres Engineer",
      location: { name: "New York, NY" },
      absolute_url: "https://boards.greenhouse.io/acme/jobs/gh_901",
      content: "Build Postgres and TypeScript microservices in NYC. $210k - $250k.",
    };
    const mockFetch: typeof fetch = async (url) => {
      if (String(url).includes("/v1/boards/acme/jobs")) {
        return new Response(JSON.stringify({ jobs: [job, job, job] }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const adapter = new SanctionedAtsIntakeAdapter({
      clock: new SimClock(Date.UTC(2026, 11, 1)), fetchImpl: mockFetch,
    });
    const res = await adapter.syncBoard({
      system: "greenhouse", slug: "acme", companyName: "Acme Corp", city: "nyc",
      maxResults: Number.NaN,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.roles.length).toBe(1);
      expect(new Set(res.roles.map((r) => r.roleId)).size).toBe(1);
      expect(res.paymentBlindRoles.length).toBe(1);
    }
  });
});
