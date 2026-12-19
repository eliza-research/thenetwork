import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { PublicAtsJobsProvider } from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);
// ~10,800 characters: past the 8,192-character listing text, so a salary
// stated after it is only reachable through the wider compensation text.
const LONG_INTRO = "Build TypeScript payment APIs with our New York team. ".repeat(200);
const MONTHLY_MIDPOINT_CENTS = Math.round((200_000 * 100) / 12);

async function fetchOne(system: "greenhouse" | "ashby" | "lever", payload: unknown) {
  const provider = new PublicAtsJobsProvider([
    { system, slug: "stripe", companyName: "Stripe" },
  ]);
  const res = await provider.fetchCandidates(
    {
      city: "nyc",
      domain: "career",
      kind: "ExtJobOrGig",
      audienceCeiling: "AudienceAdult18",
      publicTags: ["skill:typescript"],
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
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    },
  );
  expect(res.ok).toBe(true);
  expect(res.candidates).toHaveLength(1);
  return res.candidates[0]!;
}

describe("ATS compensation in the full job description", () => {
  test("reads a Greenhouse salary range stated after the opening paragraphs", async () => {
    const intro = "Build TypeScript payment APIs with our New York team. ".repeat(30);
    const candidate = await fetchOne("greenhouse", {
      jobs: [
        {
          id: 8138044,
          title: "Staff TypeScript Engineer",
          location: { name: "New York, NY" },
          absolute_url: "https://job-boards.greenhouse.io/stripe/jobs/8138044",
          content: `<p>${intro}</p><p>The annual salary range for this role is $180,000 - $220,000.</p>`,
        },
      ],
    });
    expect(candidate.priceCents).toBe(MONTHLY_MIDPOINT_CENTS);
  });

  test("reads an Ashby salary range stated late in a long description", async () => {
    const candidate = await fetchOne("ashby", {
      jobs: [
        {
          id: "ashby-late-pay",
          title: "Staff TypeScript Engineer",
          location: "New York, NY",
          jobUrl: "https://jobs.ashbyhq.com/stripe/ashby-late-pay",
          descriptionPlain: `${LONG_INTRO} Salary: $180,000 - $220,000.`,
        },
      ],
    });
    expect(candidate.priceCents).toBe(MONTHLY_MIDPOINT_CENTS);
  });

  test("reads a Lever salary range stated late in a long description", async () => {
    const candidate = await fetchOne("lever", [
      {
        id: "lever-late-pay",
        text: "Staff TypeScript Engineer",
        categories: { location: "New York, NY" },
        hostedUrl: "https://jobs.lever.co/stripe/lever-late-pay",
        descriptionPlain: `${LONG_INTRO} Salary: $180,000 - $220,000.`,
      },
    ]);
    expect(candidate.priceCents).toBe(MONTHLY_MIDPOINT_CENTS);
  });

  test("ignores decoy dollar figures stated before the real salary range", async () => {
    const decoys =
      "Our customers save $50,000 - $80,000 a year, we raised $40,000,000, " +
      "and new hires get a $25,000 signing bonus. ";
    const candidate = await fetchOne("greenhouse", {
      jobs: [
        {
          id: 8138045,
          title: "Staff TypeScript Engineer",
          location: { name: "New York, NY" },
          absolute_url: "https://job-boards.greenhouse.io/stripe/jobs/8138045",
          content: `<p>${decoys}${LONG_INTRO}</p><p>Salary: $180,000 - $220,000.</p>`,
        },
      ],
    });
    expect(candidate.priceCents).toBe(MONTHLY_MIDPOINT_CENTS);
  });

  test("does not read a salary range stated past the compensation text cap", async () => {
    // Pins the deliberate 32,768-character bound on compensation parsing:
    // a range beyond it is dropped rather than scanned for without limit.
    const hugeIntro = "Build TypeScript payment APIs with our New York team. ".repeat(700);
    const candidate = await fetchOne("greenhouse", {
      jobs: [
        {
          id: 8138046,
          title: "Staff TypeScript Engineer",
          location: { name: "New York, NY" },
          absolute_url: "https://job-boards.greenhouse.io/stripe/jobs/8138046",
          content: `<p>${hugeIntro}</p><p>Salary: $180,000 - $220,000.</p>`,
        },
      ],
    });
    expect(candidate.priceCents).toBeUndefined();
  });
});
