import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

describe("ATS intake executive seniority", () => {
  test("director, VP, chief and head-of titles are principal, not mid", async () => {
    const titles = [
      "Director of Engineering",
      "VP of Engineering",
      "Vice President of Product",
      "Chief Technology Officer",
      "Head of Product",
      "Backend Engineer",
    ];
    const jobs = titles.map((title, i) => ({
      id: `gh_30${i}`,
      title,
      location: { name: "New York, NY" },
      absolute_url: `https://boards.greenhouse.io/acme/jobs/gh_30${i}`,
      content: "Build Postgres and TypeScript microservices in NYC.",
    }));
    const mockFetch: typeof fetch = async (url) => {
      if (String(url).includes("/v1/boards/acme/jobs")) {
        return new Response(JSON.stringify({ jobs }), {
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
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.roles.map((r) => r.seniority)).toEqual([
        "principal", "principal", "principal", "principal", "principal", "mid",
      ]);
    }
  });
});
