import { describe, expect, test } from "vitest";
import { PublicAtsJobsProvider } from "../src/external-recs/career.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

function provider() {
  return new PublicAtsJobsProvider([
    { system: "greenhouse", slug: "goodco", companyName: "GoodCo", cities: ["nyc"] },
    { system: "lever", slug: "deadco", companyName: "DeadCo", cities: ["nyc"] },
  ]);
}

function query() {
  return {
    city: "nyc",
    domain: "business",
    kind: "ExtJobOrGig",
    audienceCeiling: "AudienceAdult18",
    publicTags: ["skill:frontend_react"],
    limit: 6,
  } as never;
}

function ctx(fetchImpl: unknown) {
  return {
    clock: { now: () => NOW },
    env: {},
    userAgent: "t",
    timeoutMs: 5_000,
    maxResponseBytes: 8 * 1024 * 1024,
    allowLiveNetwork: false,
    fetchImpl,
  } as never;
}

const goodBoard = async () =>
  new Response(
    JSON.stringify({
      jobs: [
        {
          id: 123,
          title: "React Engineer",
          location: { name: "New York, NY" },
          absolute_url: "https://boards.greenhouse.io/goodco/jobs/123",
          content: "Build React apps in New York.",
        },
      ],
    }),
    { status: 200 },
  );

describe("PublicAtsJobsProvider board failure isolation", () => {
  test("one board's network failure does not lose earlier boards' candidates", async () => {
    const fetchMock = async (input: unknown) => {
      if (String(input).includes("goodco")) return goodBoard();
      throw new TypeError("fetch failed");
    };
    const res = await provider().fetchCandidates(query(), ctx(fetchMock));
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.title)).toEqual(["React Engineer at GoodCo"]);
  });

  test("a captcha/block on a later board does not discard earlier candidates", async () => {
    const fetchMock = async (input: unknown) => {
      if (String(input).includes("goodco")) return goodBoard();
      return new Response("Please complete the captcha to continue", { status: 403 });
    };
    const res = await provider().fetchCandidates(query(), ctx(fetchMock));
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.title)).toEqual(["React Engineer at GoodCo"]);
  });
});
