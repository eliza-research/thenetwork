import { describe, expect, test } from "vitest";
import type { Clock } from "@thenetwork/core";
import {
  HnHiringProvider,
  HnSeekingWorkProvider,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const fixedClock: Clock = { now: () => NOW };

const FILLER =
  "We are a small team building tools for independent clinics. " +
  "You will own features end to end, talk to customers every week, " +
  "and ship in small slices with a calm on-call rotation. " +
  "We value clear writing, boring technology, and kind code review. ";

function hnFetch(commentText: string, storyTitle: string): ExternalRecFetchContext["fetchImpl"] {
  return async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("ask_hn")) {
      return new Response(
        JSON.stringify({
          hits: storyTitle ? [{ objectID: "46000001", title: storyTitle, created_at_i: Math.floor(NOW / 1000) - 86_400 }] : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        hits: [
          {
            objectID: "46000002",
            created_at_i: Math.floor(NOW / 1000) - 3_600,
            story_title: storyTitle,
            comment_text: commentText,
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

function ctx(fetchImpl: ExternalRecFetchContext["fetchImpl"]): ExternalRecFetchContext {
  return {
    clock: fixedClock,
    env: {},
    userAgent: "TheNetworkTest/1.0",
    timeoutMs: 5_000,
    maxResponseBytes: 256 * 1024,
    allowLiveNetwork: false,
    fetchImpl,
  };
}

const QUERY = {
  city: "nyc",
  domain: "career",
  kind: "ExtJobOrGig",
  audienceCeiling: "AudienceAdult18",
  publicTags: [],
  limit: 5,
} as const;

describe("HN providers read the full comment, not the display snippet", () => {
  test("recognizes late hiring and work cues when the discussion is missing", async () => {
    const intro = FILLER.repeat(2);
    const hiring = await new HnHiringProvider().fetchCandidates(
      QUERY, ctx(hnFetch(`${intro}Hiring a developer. Compensation: $120,000 per year. Travel costs $40 - $60.`, "")),
    );
    expect(hiring.candidates[0]?.priceCents).toBe(1_000_000);
    const seeking = await new HnSeekingWorkProvider().fetchCandidates(
      QUERY, ctx(hnFetch(`${intro}Seeking work in NYC.`, "")),
    );
    expect(seeking.candidates).toHaveLength(1);
  });

  test("HnHiringProvider parses pay and stack tags past char 260", async () => {
    const comment =
      `FreshLabs | Staff Backend Engineer | NYC Hybrid | ${FILLER}` +
      "Stack: Postgres and distributed systems. Compensation: $200k - $240k.";
    expect(comment.indexOf("$200k")).toBeGreaterThan(260);

    const res = await new HnHiringProvider().fetchCandidates(
      QUERY,
      ctx(hnFetch(comment, "Ask HN: Who is hiring? (December 2026)")),
    );

    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.priceCents).toBe(Math.round((220_000 * 100) / 12));
    expect(res.candidates[0]!.tags).toContain("skill:backend_postgres");
    expect(res.candidates[0]!.summary.length).toBeLessThanOrEqual(260);
  });

  test("HnSeekingWorkProvider extracts stack tags past char 260", async () => {
    const comment =
      `SEEKING WORK | Software engineer | NYC | ${FILLER}` +
      "Deep experience with Postgres and distributed systems.";
    expect(comment.indexOf("Postgres")).toBeGreaterThan(260);

    const res = await new HnSeekingWorkProvider().fetchCandidates(
      QUERY,
      ctx(hnFetch(comment, "Ask HN: Who wants to be hired? (December 2026)")),
    );

    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.tags).toContain("skill:backend_postgres");
    expect(res.candidates[0]!.summary.length).toBeLessThanOrEqual(260);
  });
});
