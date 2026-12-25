import { describe, expect, test } from "vitest";
import { detailProse, detailTags } from "../src/packs/network/taxonomy.ts";

describe("detailTags", () => {
  test("a hyphenated detail tag is read whole, once", () => {
    expect(detailTags("tags: free-low-cost, hype_pitch, free-low-cost")).toEqual(["free-low-cost", "hype_pitch"]);
  });
  test("detail prose drops the whole hyphenated tag list", () => {
    expect(detailProse("meet founders tags: free-low-cost, hype_pitch").trim()).toBe("meet founders");
  });
});
