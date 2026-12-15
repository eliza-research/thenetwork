import { describe, expect, test } from "vitest";
import { detailTags } from "../src/packs/network/taxonomy.ts";

describe("eng-detail-tags-colon", () => {
  test("eng-detail-tags-colon", () => {
    expect(detailTags("tags: interest:running, hype_pitch")).toContain("interest:running");
    expect(detailTags("tags: hype_pitch")).toEqual(["hype_pitch"]);
  });
});
