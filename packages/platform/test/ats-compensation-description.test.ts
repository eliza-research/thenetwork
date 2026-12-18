import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { PublicAtsJobsProvider } from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("ATS compensation in the full job description", () => {
  test("reads a Greenhouse salary range stated after the opening paragraphs", async () => {
    const provider = new PublicAtsJobsProvider([
      { system: "greenhouse", slug: "stripe", companyName: "Stripe" },
    ]);
    const intro = "Build TypeScript payment APIs with our New York team. ".repeat(30);
    const res = await provider.fetchCandidates(
      {
        city: "nyc",
        domain: "business",
        kind: "ExtJobOrGig",
        audienceCeiling: "AudienceAdult18",
        publicTags: ["skill:typescript"],
        limit: 10,
      },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 8 * 1024 * 1024,
        userAgent: "TestAgent/1.0",
        env: {},
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              jobs: [
                {
                  id: 8138044,
                  title: "Staff TypeScript Engineer",
                  location: { name: "New York, NY" },
                  absolute_url: "https://job-boards.greenhouse.io/stripe/jobs/8138044",
                  content: `<p>${intro}</p><p>The annual salary range for this role is $180,000 - $220,000.</p>`,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.priceCents).toBe(Math.round((200_000 * 100) / 12));
  });
});
