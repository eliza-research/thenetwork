import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { HnHiringProvider, HnSeekingWorkProvider } from "../src/external-recs/career.ts";
import type { ExternalRecFetchFn } from "../src/external-recs/types.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);
const STORY_ID = 46000000;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function ctxWithHits(hits: Array<Record<string, unknown>>) {
  const fetchImpl: ExternalRecFetchFn = async () => jsonResponse({ hits });
  return {
    clock: new SimClock(START_MS),
    allowLiveNetwork: true,
    fetchImpl,
    timeoutMs: 5000,
    maxResponseBytes: 256 * 1024,
    userAgent: "test-agent",
    env: {},
  };
}

const query = {
  city: "nyc" as const,
  domain: "business" as const,
  kind: "ExtJobOrGig" as const,
  publicTags: [],
  audienceCeiling: "AudienceAdult18" as const,
  limit: 5,
};

describe("HN thread providers", () => {
  test("a nested reply in Who is hiring is discussion, not a job listing", async () => {
    const nowSec = Math.floor(START_MS / 1000);
    const base = {
      created_at_i: nowSec - 86_400,
      story_id: STORY_ID,
      story_title: "Ask HN: Who is hiring? (November 2026)",
    };
    const res = await new HnHiringProvider().fetchCandidates(query, ctxWithHits([
      { ...base, objectID: "46000001", parent_id: STORY_ID, comment_text: "TopCo | Backend Engineer | NYC | Remote" },
      { ...base, objectID: "46000002", parent_id: 46000001, comment_text: "ReplyCo | Backend Engineer | NYC | Remote, we discussed this above" },
      { ...base, objectID: "46000003", comment_text: "NoParentCo | Backend Engineer | NYC | Remote" },
    ]));
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.id)).toEqual(["hn-hiring:46000001", "hn-hiring:46000003"]);
  });

  test("a nested reply in Who wants to be hired is discussion, not a talent listing", async () => {
    const nowSec = Math.floor(START_MS / 1000);
    const base = {
      created_at_i: nowSec - 86_400,
      story_id: STORY_ID,
      story_title: "Ask HN: Who wants to be hired? (November 2026)",
    };
    const res = await new HnSeekingWorkProvider().fetchCandidates(query, ctxWithHits([
      { ...base, objectID: "46000011", parent_id: STORY_ID, comment_text: "Location: NYC | Remote: yes | Backend engineer seeking work" },
      { ...base, objectID: "46000012", parent_id: 46000011, comment_text: "Location: NYC | Remote: yes | Replying to ask about rates, seeking work too" },
    ]));
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.id)).toEqual(["hn-seeking:46000011"]);
  });
});
