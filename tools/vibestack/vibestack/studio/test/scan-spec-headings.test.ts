import { describe, expect, it } from "vitest";
import { outlineOf } from "../src/markdown.ts";
import { scanSpec } from "../../scan.ts";

describe("scanSpec headings", () => {
  it("reads a tab after the hashes as a story or rule heading, like a space", () => {
    expect(scanSpec("##\tA story\n###\tA rule\nprose").map((line) => line.kind)).toEqual(["story", "rule", "prose"]);
    const outline = outlineOf("spec/example.md", "# Example\n\n##\tA story\n\n###\tA rule\n\nBody.\n");
    expect(outline.stories.map((story) => story.title)).toEqual(["A story"]);
    expect(outline.stories[0]?.rules.map((rule) => rule.title)).toEqual(["A rule"]);
  });

  it("still reads deeper headings and a hash run with no space as prose", () => {
    expect(scanSpec("#### Deep\n##NoSpace\n###NoSpace").map((line) => line.kind)).toEqual(["prose", "prose", "prose"]);
  });
});
