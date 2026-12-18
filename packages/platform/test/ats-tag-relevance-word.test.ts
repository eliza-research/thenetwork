import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { PublicAtsJobsProvider, type ExternalRecFetchFn } from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

test("PublicAtsJobsProvider tag relevance matches whole words, not slugs inside other words", async () => {
  const fetchMock: ExternalRecFetchFn = async () =>
    new Response(
      JSON.stringify({
        jobs: [
          {
            id: "ops-1",
            title: "Available Operations Lead",
            department: "Operations",
            location: "New York, NY",
            publishedAt: "2026-11-14T10:00:00Z",
            descriptionPlain: "Coordinate schedules and vendors",
          },
          {
            id: "parts-1",
            title: "Parts Manager",
            department: "Supply",
            location: "New York, NY",
            publishedAt: "2026-11-14T10:00:00Z",
            descriptionPlain: "Inventory counts and vendor orders",
          },
          {
            id: "ai-1",
            title: "AI Engineer",
            department: "Engineering",
            location: "New York, NY",
            publishedAt: "2026-11-14T10:00:00Z",
            descriptionPlain: "Build models with the team",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const res = await new PublicAtsJobsProvider([
    { system: "ashby", slug: "acme", companyName: "Acme" },
  ]).fetchCandidates(
    {
      city: "nyc",
      domain: "business",
      kind: "ExtJobOrGig",
      // "ai" is a substring of "Available" and "arts" of "Parts": neither job is
      // about AI or the arts, so only the AI Engineer job may survive the
      // relevance filter.
      publicTags: ["interest:ai", "interest:arts"],
      audienceCeiling: "AudienceAdult18",
      limit: 5,
    },
    {
      clock: new SimClock(START_MS),
      allowLiveNetwork: true,
      fetchImpl: fetchMock,
      timeoutMs: 5000,
      maxResponseBytes: 256 * 1024,
      userAgent: "test-agent",
      env: {},
    },
  );

  expect(res.ok).toBe(true);
  expect(res.candidates.map(c => c.id)).toEqual(["ats:ashby:acme:ai-1"]);
});
