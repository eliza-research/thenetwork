import { describe, expect, test } from "vitest";
import { scrubFacet } from "../src/scrub.ts";

const facet = {
  id: "f1", memberId: "m1", kind: "trait", value: "reach me at maya@example.com",
  tags: ["contact:maya@example.com", "chess"], scope: "shareable", provenance: "said", confidence: 1,
} as never;

describe("scrubFacet tags", () => {
  test("contact details in facet tags are masked like the value when not revealed", () => {
    const out = scrubFacet(facet, false);
    expect(out.value).not.toContain("maya@example.com");
    expect(out.tags[0]).not.toContain("maya@example.com");
    expect(out.tags[1]).toBe("chess");
  });

  test("reveal mode leaves value and tags untouched", () => {
    const out = scrubFacet(facet, true);
    expect(out.tags).toEqual(["contact:maya@example.com", "chess"]);
  });
});
