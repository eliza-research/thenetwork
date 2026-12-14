import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

describe("ATS intake seniority spellings", () => {
  test("hyphenated new-grad and intern titles are junior", async () => {
    const titles = [
      "New-Grad Backend Engineer",
      "Software Engineering Intern",
      "New Grad Backend Engineer",
      "Senior Backend Engineer",
      "Backend Engineer",
    ];
    const jobs = titles.map((title, i) => ({
      id: `gh_9${i}`,
      title,
      location: { name: "New York, NY" },
      absolute_url: `https://boards.greenhouse.io/acme/jobs/gh_9${i}`,
      content: "Build Postgres and TypeScript microservices in NYC. $210k - $250k.",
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
      expect(res.roles.map((r) => r.seniority)).toEqual(["junior", "junior", "junior", "senior", "mid"]);
    }
  });
});
