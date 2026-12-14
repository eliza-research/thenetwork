import { describe, expect, test } from "vitest";
import { boundedTagDeltaPm } from "../src/tags/affinity.ts";

describe("core-tag-delta-proto-lane", () => {
  test("core-tag-delta-proto-lane", () => {
    expect(boundedTagDeltaPm({ hasStructured: true, scorePm: 500 } as never, "toString" as never)).toBe(0);
    expect(boundedTagDeltaPm({ hasStructured: true, scorePm: 500 } as never, "Friend")).toBe(60);
  });
});
