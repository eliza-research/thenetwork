import { describe, expect, test } from "vitest";
import { cosine } from "../src/embed.ts";

describe("cosine-length-mismatch", () => {
  test("cosine-length-mismatch", () => {
    expect(cosine([1, 100], [1])).toBe(0);
    expect(cosine([1], [1, 100])).toBe(0);
    expect(cosine([1, 0], [1, 0])).toBe(1);
    expect(cosine([3, 4], [4, 3])).toBeCloseTo(0.96);
  });
});
