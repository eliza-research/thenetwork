import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-source-padded", () => {
  test("eng-basis-source-padded", () => {
    expect(basisOf({ source: " Chat ", provenance: "imported", confidence: 1 })).toBe("stated");
    expect(basisOf({ source: " Vouch ", provenance: "imported", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "gmail", provenance: "imported", confidence: 1 })).toBe("observed");
  });
});
