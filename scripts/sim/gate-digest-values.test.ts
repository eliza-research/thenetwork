import { describe, expect, it } from "vitest";
import { digest } from "./gate.ts";

describe("sim gate digest values JSON would erase", () => {
  it("a NaN or infinite score does not digest as null", () => {
    expect(digest({ score: Number.NaN })).not.toBe(digest({ score: null }));
    expect(digest({ score: Number.POSITIVE_INFINITY })).not.toBe(digest({ score: null }));
    expect(digest({ score: Number.NEGATIVE_INFINITY })).not.toBe(digest({ score: Number.POSITIVE_INFINITY }));
    expect(digest([Number.NaN])).not.toBe(digest([null]));
  });

  it("-0 does not digest as 0, and a missing value is not an absent field", () => {
    expect(digest({ delta: -0 })).not.toBe(digest({ delta: 0 }));
    expect(digest({ score: undefined })).not.toBe(digest({}));
    expect(digest(undefined)).not.toBe(digest(null));
  });

  it("ordinary outputs still digest by value", () => {
    expect(digest({ score: 1.5, tags: ["a", "b"] })).toBe(digest({ score: 1.5, tags: ["a", "b"] }));
    expect(digest({ score: 1.5 })).not.toBe(digest({ score: 2.5 }));
  });
});
