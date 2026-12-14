import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("ntwrk.work ATS sync imported count", () => {
  test("a synced role refused at intake is not counted or returned as imported", async () => {
    const jobs = [
      {
        id: "gh_901",
        title: "Senior Backend Postgres Engineer",
        location: { name: "New York, NY" },
        absolute_url: "https://boards.greenhouse.io/acme/jobs/gh_901",
        content: "Build Postgres and TypeScript microservices in NYC. $210k - $250k.",
      },
      {
        id: "gh_902",
        // A contact address in the title trips the intake LeakGuard screening.
        title: "Backend Engineer (jobs@acme.example)",
        location: { name: "New York, NY" },
        absolute_url: "https://boards.greenhouse.io/acme/jobs/gh_902",
        content: "Build Postgres and TypeScript microservices in NYC. $210k - $250k.",
      },
    ];
    const mockFetch: typeof fetch = async (url) => {
      if (String(url).includes("/v1/boards/acme/jobs")) {
        return new Response(JSON.stringify({ jobs }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const clock = new SimClock(Date.UTC(2026, 11, 1));
    const atsAdapter = new SanctionedAtsIntakeAdapter({ clock, fetchImpl: mockFetch });
    const engine = new HiringComplianceEngine({ clock });

    const res = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/ats/sync",
      body: { system: "greenhouse", slug: "acme", companyName: "Acme Corp", city: "nyc" },
    }, { atsAdapter });

    expect(res?.status).toBe(200);
    // Only the clean role was stored, so only it counts as imported.
    expect(engine.listPaymentBlindRoles()).toHaveLength(1);
    expect(res?.body.importedCount).toBe(1);
    const returned = res?.body.paymentBlindRoles as { title: string }[];
    expect(returned).toHaveLength(1);
    expect(returned[0]!.title).not.toContain("jobs@acme.example");
  });
});
