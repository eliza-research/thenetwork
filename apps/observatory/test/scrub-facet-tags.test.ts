import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { scrubFacet } from "../src/scrub.ts";

const facet: Facet = {
  id: "facet-1", memberId: "mem_1", kind: "interest",
  value: "reach maya@example.com about trail running",
  tags: ["maya@example.com", "trail-running"],
  scope: "shareable", provenance: "said", confidence: 1,
};

describe("scrubFacet tags", () => {
  test("a contact detail in a tag is masked like one in the value", () => {
    const scrubbed = scrubFacet(facet, false);
    expect(scrubbed.value).toBe("reach [email] about trail running");
    expect(scrubbed.tags).toEqual(["[email]", "trail-running"]);
  });

  test("reveal mode leaves the facet untouched", () => {
    expect(scrubFacet(facet, true)).toBe(facet);
  });
});
