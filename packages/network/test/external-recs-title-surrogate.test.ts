import { describe, expect, test } from "vitest";
import type { ExternalRecommendation } from "@thenetwork/core";
import { formatExternalRecsSms } from "../service/fallback.ts";

const rec = (title: string) =>
  ({ title, url: "https://example.com/event", city: "nyc" } as unknown as ExternalRecommendation);

describe("formatExternalRecsSms title truncation", () => {
  test("an emoji straddling the 80-char cut is dropped whole, not halved", () => {
    const { body } = formatExternalRecsSms([rec(`${"a".repeat(79)}\u{1F600}b`)], { includeControls: false });
    expect(body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(body).toContain("a".repeat(79));
    expect(body).not.toContain("\u{1F600}");
  });

  test("a short title with an emoji is unchanged", () => {
    const { body } = formatExternalRecsSms([rec("Picnic \u{1F600}")], { includeControls: false });
    expect(body).toContain("Picnic \u{1F600}");
  });
});
