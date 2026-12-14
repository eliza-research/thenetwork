import { describe, expect, it } from "vitest";
import { boundedTagDeltaPm } from "../src/tags/affinity.ts";

describe("boundedTagDeltaPm", () => {
  it("gives no delta for an unreadable structured score", () => {
    expect(boundedTagDeltaPm({ hasStructured: true, scorePm: Number.NaN, matchedTags: [] }, "Friend")).toBe(0);
    expect(boundedTagDeltaPm({ hasStructured: true, scorePm: Number.POSITIVE_INFINITY, matchedTags: [] }, "Friend")).toBe(120);
    expect(boundedTagDeltaPm({ hasStructured: true, scorePm: Number.NEGATIVE_INFINITY, matchedTags: [] }, "Date")).toBe(0);
  });

  it("still bounds readable structured scores by lane", () => {
    expect(boundedTagDeltaPm({ hasStructured: true, scorePm: 500, matchedTags: [] }, "Friend")).toBe(60);
    expect(boundedTagDeltaPm({ hasStructured: true, scorePm: 2000, matchedTags: [] }, "Date")).toBe(80);
    expect(boundedTagDeltaPm({ hasStructured: true, scorePm: -500, matchedTags: [] }, "Friend")).toBe(0);
    expect(boundedTagDeltaPm({ hasStructured: false, scorePm: 1000, matchedTags: [] }, "Friend")).toBe(0);
  });
});
