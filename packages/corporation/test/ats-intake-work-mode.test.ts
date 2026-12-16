import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

describe("ATS intake work mode", () => {
  test("the structured workplace type wins over remote and hybrid words in the description", async () => {
    const jobs = [
      {
        id: "ash_hybrid",
        title: "Backend Engineer",
        location: "New York, NY",
        workplaceType: "Hybrid",
        isRemote: false,
        jobUrl: "https://jobs.ashbyhq.com/acme/ash_hybrid",
        descriptionPlain: "Hybrid role in our NYC office. Remote Fridays and a remote-first culture.",
      },
      {
        id: "ash_onsite",
        title: "Platform Engineer",
        location: "New York, NY",
        workplaceType: "OnSite",
        isRemote: false,
        jobUrl: "https://jobs.ashbyhq.com/acme/ash_onsite",
        descriptionPlain: "Onsite in NYC five days a week. No remote work for this role.",
      },
      {
        id: "ash_remote",
        title: "Frontend Engineer",
        location: "Remote - US",
        workplaceType: "Remote",
        isRemote: true,
        jobUrl: "https://jobs.ashbyhq.com/acme/ash_remote",
        descriptionPlain: "Fully remote role. We meet for hybrid team offsites twice a year.",
      },
    ];
    const mockFetch: typeof fetch = async (url) => {
      if (String(url).includes("/posting-api/job-board/acme")) {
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
      system: "ashby", slug: "acme", companyName: "Acme Corp", city: "nyc",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const byTitle = new Map(res.roles.map((r) => [r.title, r.workMode]));
      expect(byTitle.get("Backend Engineer at Acme Corp")).toBe("hybrid");
      expect(byTitle.get("Platform Engineer at Acme Corp")).toBe("onsite");
      expect(byTitle.get("Frontend Engineer at Acme Corp")).toBe("remote");
      expect(res.paymentBlindRoles.map((r) => r.workMode).sort()).toEqual(["hybrid", "onsite", "remote"]);
    }
  });
});
