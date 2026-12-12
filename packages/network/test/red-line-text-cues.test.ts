import { describe, expect, it } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("venue red-line text cues", () => {
  it("reads existing red-line tags from member text", () => {
    expect(extractRedLineTags("women only please")).toContain("women_only");
    expect(extractRedLineTags("all ages only")).toContain("all_ages");
    expect(extractRedLineTags("I can't walk far")).toContain("low_walking");
    expect(extractRedLineTags("minimal walking please")).toContain("low_walking");
    expect(extractRedLineTags("sober curious, mocktail friendly")).toContain("alcohol_optional");
    expect(extractRedLineTags("all ages welcome at the park")).not.toContain("all_ages");
  });
});
