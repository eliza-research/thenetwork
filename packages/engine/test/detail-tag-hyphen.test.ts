import { describe, expect, test } from "vitest";
import { detailProse, detailTags, isMoonshotColdAsk } from "../src/packs/network/taxonomy.ts";

describe("detailTags hyphenated tags", () => {
  test("a hyphenated tag reads in canonical form and later tags survive", () => {
    expect(detailTags("tags: hype-pitch, moonshot_8rung")).toEqual(["hype_pitch", "moonshot_8rung"]);
    expect(isMoonshotColdAsk({ details: "tags: free-low-cost, moonshot-8rung" })).toBe(true);
    expect(detailProse("meet weekly tags: hype-pitch, moonshot_8rung")).not.toContain("moonshot");
  });
  test("underscore, uppercase and absent tag lists are unchanged", () => {
    expect(detailTags("tags: HYPE_PITCH, step_ahead_peer")).toEqual(["hype_pitch", "step_ahead_peer"]);
    expect(detailTags("no tags here")).toEqual([]);
    expect(detailTags(undefined)).toEqual([]);
  });
});
