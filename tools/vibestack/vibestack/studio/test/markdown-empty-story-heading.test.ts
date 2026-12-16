import { describe, expect, it } from "vitest";
import { outlineOf, textOf } from "../src/markdown.ts";

describe("studio markdown outline round trip", () => {
  it("rules before the first story do not gain an empty story heading", () => {
    const text = "### Rule A\n\nbody\n";
    const outline = outlineOf("spec/example.md", text);
    expect(outline.stories[0]?.title).toBe("");
    expect(textOf(outline)).toBe(text);
    expect(textOf(outline)).not.toContain("## \n");
  });

  it("a named story keeps its heading", () => {
    const text = "## Story A\n\n### Rule A\n\nbody\n";
    expect(textOf(outlineOf("spec/example.md", text))).toBe(text);
  });
});
