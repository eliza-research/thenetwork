import { describe, expect, it } from "vitest";
import { centroid, localEmbed } from "../src/embed.ts";
describe("embedding dimension", () => {
  it("refuses zero and fractional dims", () => {
    expect(localEmbed("coffee walk", 16)).toHaveLength(16);
    expect(() => localEmbed("coffee walk", 0)).toThrow(RangeError);
    expect(() => localEmbed("coffee walk", 2.5)).toThrow(RangeError);
    expect(() => centroid([[1, 0]], 0)).toThrow(RangeError);
  });
});
