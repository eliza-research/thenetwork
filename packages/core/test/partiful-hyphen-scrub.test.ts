import { describe, expect, test } from "vitest";
import { scrubPartifulTelecomCopy } from "../src/externalEvents.ts";
describe("scrubPartifulTelecomCopy hyphenated phrases", () => {
  test("hyphenated phrases scrub like spaced ones", () => {
    const out = scrubPartifulTelecomCopy("bar-crawl then happy-hour at a wine-bar and beer-hall");
    expect(out.text).not.toMatch(/bar-crawl|happy-hour|wine-bar|beer-hall/);
    expect(out.scrubbedTerms).toEqual(expect.arrayContaining(["bar crawl", "happy hour", "wine bar", "beer hall/garden"]));
    expect(scrubPartifulTelecomCopy("coffee and a walk").scrubbedTerms).toEqual([]);
  });
});
