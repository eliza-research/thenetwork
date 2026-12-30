import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { PublicAtsJobsProvider } from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("ATS tag relevance in the full job description", () => {
  test("keeps a Greenhouse job whose matching skill is stated past the 8,192-character listing text", async () => {
    const provider = new PublicAtsJobsProvider([
      { system: "greenhouse", slug: "stripe", companyName: "Stripe" },
    ]);
    const intro = "Join our New York team and help merchants grow with reliable payment products. ".repeat(120);
    const res = await provider.fetchCandidates(
      {
        city: "nyc",
        domain: "career",
        kind: "ExtJobOrGig",
        audienceCeiling: "AudienceAdult18",
        publicTags: ["skill:backend_postgres"],
        limit: 10,
      },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: false,
        timeoutMs: 5_000,
        maxResponseBytes: 8 * 1024 * 1024,
        userAgent: "TestAgent/1.0",
        env: {},
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              jobs: [
                {
                  id: 8138045,
                  title: "Staff Specialist",
                  location: { name: "New York, NY" },
                  absolute_url: "https://job-boards.greenhouse.io/stripe/jobs/8138045",
                  content: `<p>${intro}</p><p>You will design Postgres schemas and tune queries for high-volume ledgers.</p>`,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.tags).toContain("skill:backend_postgres");
  });
});
