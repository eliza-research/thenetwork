import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

describe("ATS intake seniority inference", () => {
  test("intern, jr, and lead titles carry their canonical seniority", async () => {
    const titles = [
      "Software Engineering Intern",
      "Jr. Backend Engineer",
      "Engineering Lead",
      "Internal Tools Engineer",
      "Lead Generation Specialist",
    ];
    const jobs = titles.map((title, i) => ({
      id: `gh_20${i}`,
      title,
      location: { name: "New York, NY" },
      absolute_url: `https://boards.greenhouse.io/acme/jobs/gh_20${i}`,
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
      const byTitle = new Map(res.roles.map((r) => [r.title, r.seniority]));
      expect(byTitle.get("Software Engineering Intern")).toBe("junior");
      expect(byTitle.get("Jr. Backend Engineer")).toBe("junior");
      expect(byTitle.get("Engineering Lead")).toBe("staff");
      expect(byTitle.get("Internal Tools Engineer")).toBe("mid");
      expect(byTitle.get("Lead Generation Specialist")).toBe("mid");
    }
  });
});
