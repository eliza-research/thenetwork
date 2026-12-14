import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

describe("ATS intake role id collisions", () => {
  test("jobs whose ids sanitise to the same role id both sync", async () => {
    const jobs = [
      { id: "a/b", title: "Senior Backend Engineer", location: { name: "New York, NY" },
        absolute_url: "https://boards.greenhouse.io/acme/jobs/a-b", content: "Build services in NYC." },
      { id: "a_b", title: "Senior Frontend Engineer", location: { name: "New York, NY" },
        absolute_url: "https://boards.greenhouse.io/acme/jobs/a_b", content: "Build interfaces in NYC." },
    ];
    const mockFetch: typeof fetch = async (url) =>
      String(url).includes("/v1/boards/acme/jobs")
        ? new Response(JSON.stringify({ jobs }), { status: 200, headers: { "content-type": "application/json" } })
        : new Response("not found", { status: 404 });
    const adapter = new SanctionedAtsIntakeAdapter({ clock: new SimClock(Date.UTC(2026, 11, 1)), fetchImpl: mockFetch });
    const res = await adapter.syncBoard({ system: "greenhouse", slug: "acme", companyName: "Acme Corp", city: "nyc" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.roles).toHaveLength(2);
      expect(new Set(res.roles.map((r) => r.roleId)).size).toBe(2);
      expect(res.paymentBlindRoles).toHaveLength(2);
    }
  });
});
