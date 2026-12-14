import { describe, expect, test } from "vitest";
import { boundedTagDeltaPm } from "../src/tags/affinity.ts";

describe("core-tag-delta-nan", () => {
  test("core-tag-delta-nan", () => {
    expect(boundedTagDeltaPm({ scorePm: Number.NaN, hasStructured: true, matchedTags: [] }, "Friend")).toBe(0);
    expect(boundedTagDeltaPm({ scorePm: 1000, hasStructured: true, matchedTags: [] }, "Friend")).toBe(120);
  });
});
