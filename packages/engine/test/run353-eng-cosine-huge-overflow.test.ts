import { describe, expect, test } from "vitest";
import { cosine } from "../src/embed.ts";

describe("eng-cosine-huge-overflow", () => {
  test("eng-cosine-huge-overflow", () => {
    expect(cosine([1e308, 0], [1e308, 0])).toBe(1);
    expect(cosine([3, 4], [3, 4])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
  });
});
