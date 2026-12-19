import { describe, expect, test } from "vitest";
import { ExternalFallbackOrchestrator } from "../service/fallback.ts";

const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);

function item(id: string) {
  return {
    id,
    provider: "simulated",
    domain: "friendship",
    kind: "ExtPublicEvent",
    title: `Event ${id}`,
    url: `https://example.com/${id}`,
    city: "nyc",
    venue: "Hall",
    tags: ["music"],
    audienceCeiling: "AudienceAllAges",
    vettedAllAges: true,
  };
}

function setup(hiddenCount: number) {
  const hiddenIds = Array.from({ length: hiddenCount }, (_, i) => `hidden-${i}`);
  const fresh = [item("fresh-1"), item("fresh-2"), item("fresh-3")];
  const all = [...hiddenIds.map(item), ...fresh];
  const limits: number[] = [];
  const provider = {
    getHealthSnapshots: () => ({ fake: {} }),
    query: async (input: { limit: number }) => {
      limits.push(input.limit);
      return { ok: true, items: all.slice(0, input.limit) };
    },
    quarantineKey: async () => {},
  };
  const tx = Object.assign(
    async (strings: TemplateStringsArray) => {
      const sql = strings.join(" ? ");
      if (sql.includes("distinct rec_id")) return hiddenIds.map((rec_id) => ({ rec_id }));
      if (sql.includes("count(*) filter")) return [{ daily: 0, weekly: 0 }];
      return [];
    },
    { array: (values: unknown) => values },
  );
  const orchestrator = new ExternalFallbackOrchestrator({
    clock: { now: () => NOW } as never,
    provider: provider as never,
    env: {},
  });
  const input = {
    appId: "ntwrk" as const,
    memberId: "member-1" as never,
    city: "nyc" as const,
    domain: "friendship" as const,
    memberAge: 30,
    inNetworkCount: 0,
    candidateTags: ["music"],
    hoursWaited: 999,
    memberRequested: true,
    limit: 3,
  };
  return { orchestrator, tx, input, limits };
}

describe("external fallback hidden window", () => {
  test("reads fresh recommendations past a window full of hidden ones", async () => {
    const { orchestrator, tx, input } = setup(20);
    const result = await orchestrator.fetchRecommendations(tx as never, input);
    expect(result.recs.map((r) => r.id)).toEqual(["fresh-1", "fresh-2", "fresh-3"]);
  });

  test("estimate scores fresh items past hidden ones, not the hidden ones", async () => {
    const { orchestrator, tx, input } = setup(20);
    const score = await orchestrator.estimateBestExternalRecScore(
      { ...input, candidateTags: ["music"] },
      tx as never,
    );
    expect(score).toBe(770);
  });

  test("the widened query stays capped at 60", async () => {
    const { orchestrator, tx, input, limits } = setup(100);
    await orchestrator.fetchRecommendations(tx as never, input);
    expect(limits).toEqual([60]);
  });
});
