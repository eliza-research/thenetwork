import { describe, expect, test } from "vitest";
import { centroid, cosine, localEmbed } from "../src/embed.ts";

describe("embed non-finite handling", () => {
  test("cosine is 0, not NaN, for non-finite components", () => {
    expect(cosine([Number.NaN, 1], [1, 1])).toBe(0);
    expect(cosine([Number.POSITIVE_INFINITY, 1], [1, 0])).toBe(0);
    expect(cosine([1, 0], [1, 0])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([3, 4], [4, 3])).toBeCloseTo(24 / 25);
  });

  test("centroid skips non-finite components and stays finite", () => {
    const c = centroid([[1, Number.NaN], [1, 0]], 2);
    expect(c).toHaveLength(2);
    expect(c.every((x) => Number.isFinite(x))).toBe(true);
    expect(c[0]).toBeCloseTo(1);
  });

  test("invalid dimensions return an empty vector instead of throwing", () => {
    expect(localEmbed("running club", 0)).toEqual([]);
    expect(localEmbed("running club", -4)).toEqual([]);
    expect(localEmbed("running club", 2.5)).toEqual([]);
    expect(centroid([[1, 2]], Number.NaN)).toEqual([]);
    expect(localEmbed("running club", 16)).toHaveLength(16);
  });
});
