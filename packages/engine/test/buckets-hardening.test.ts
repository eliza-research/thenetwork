import { describe, expect, it } from "vitest";
import { buildCandidateIndex } from "../src/match/index.ts";
import { postingBuckets, ordinals } from "../src/match/buckets.ts";
import type { MatchProfile } from "../src/match/profile.ts";
import type { World } from "../src/world.ts";

function makeProfile(ordinal: number, overrides: Partial<MatchProfile> = {}): MatchProfile {
  return {
    memberId: `m-${ordinal}`,
    ordinal,
    lane: "love",
    side: "open",
    market: "nyc",
    standing: 50,
    uncertainty: 5,
    packClass: 0,
    interests: [1],
    offers: [2],
    seeks: [2],
    ...overrides,
  } as unknown as MatchProfile;
}

function makeWorld(packClasses: Record<string, unknown>): World {
  return {
    pack: {
      id: "test-pack",
      vectors: {
        packClasses,
      },
    },
  } as unknown as World;
}

describe("postingBuckets hardening", () => {
  it("retains candidates whose ordinals exceed block.profiles.length", () => {
    const pHigh1 = makeProfile(5);
    const pHigh2 = makeProfile(9);
    const index = buildCandidateIndex([pHigh1, pHigh2]);
    const block = [...index.blocks.values()][0]!;
    const w = makeWorld({ cap: () => 10000 });
    const query = makeProfile(0);

    const buckets = postingBuckets(w, block, query);
    const found = new Set<number>();
    for (const b of buckets) {
      for (const ord of ordinals(b.members)) found.add(ord);
    }
    expect(found).toEqual(new Set([5, 9]));
  });

  it("isolates cached posting indices per World so cross-world reuse does not serve stale ranges", () => {
    const p0 = makeProfile(0);
    const p1 = makeProfile(1);
    const index = buildCandidateIndex([p0, p1]);
    const block = [...index.blocks.values()][0]!;

    const w1 = makeWorld({
      cap: () => 10000,
      range: (_w: World, p: MatchProfile) =>
        p.ordinal === 0 ? { own: 25, min: 20, max: 30 } : { own: 50, min: 45, max: 55 },
    });
    const w2 = makeWorld({
      cap: () => 10000,
      range: () => ({ own: 30, min: 20, max: 40 }),
    });

    const b1 = postingBuckets(w1, block, p0);
    const found1 = new Set(b1.flatMap(b => [...ordinals(b.members)]));
    expect(found1.has(1)).toBe(false);

    const b2 = postingBuckets(w2, block, p0);
    const found2 = new Set(b2.flatMap(b => [...ordinals(b.members)]));
    expect(found2.has(1)).toBe(true);
  });

  it("rejects non-finite or negative uncertainty/standing instead of hanging or silently dropping", () => {
    const p0 = makeProfile(0);
    const index = buildCandidateIndex([p0]);
    const block = [...index.blocks.values()][0]!;
    const w = makeWorld({ cap: () => 10000 });

    expect(() => postingBuckets(w, block, makeProfile(1, { uncertainty: Number.POSITIVE_INFINITY }))).toThrow(RangeError);
    expect(() => postingBuckets(w, block, makeProfile(1, { uncertainty: -1 }))).toThrow(RangeError);
    expect(() => postingBuckets(w, block, makeProfile(1, { standing: Number.NaN }))).toThrow(RangeError);
  });

  it("rejects out-of-range posting positions and missing packClasses", () => {
    const p0 = makeProfile(0);
    const index = buildCandidateIndex([p0]);
    const block = [...index.blocks.values()][0]!;
    const badBlock = {
      ...block,
      interests: new Map([[1, [99]]]),
    };
    const w = makeWorld({ cap: () => 10000 });
    expect(() => postingBuckets(w, badBlock, p0)).toThrow(RangeError);

    const noClassesWorld = { pack: { id: "no-cls", vectors: {} } } as unknown as World;
    expect(() => postingBuckets(noClassesWorld, block, p0)).toThrow(Error);
  });
});
