import { describe, expect, test } from "vitest";
import { cosine } from "../src/embed.ts";

describe("engine-cosine-huge-vectors", () => {
  test("engine-cosine-huge-vectors", () => {
    expect(cosine([1e308, 0], [1e308, 0])).toBe(1);
    expect(cosine([1e308, 0], [-1e308, 0])).toBe(-1);
    expect(cosine([3, 4], [3, 4])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
  });
});
