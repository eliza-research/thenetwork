import { describe, expect, test } from "vitest";
import { detailProse, detailTags, isHypePitchIntent } from "../src/packs/network/taxonomy.ts";
describe("detailTags hyphenated tags", () => {
  test("hyphenated tags read as underscored ids and prose is trimmed", () => {
    expect(detailTags("meet founders tags: hype-pitch, moonshot-8rung")).toEqual(["hype_pitch", "moonshot_8rung"]);
    expect(isHypePitchIntent({ details: "tags: hype-pitch" })).toBe(true);
    expect(detailProse("meet founders tags: hype-pitch")).toBe("meet founders");
  });
});
