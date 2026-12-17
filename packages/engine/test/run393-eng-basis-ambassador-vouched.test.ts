import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-ambassador-vouched", () => {
  test("eng-basis-ambassador-vouched", () => {
    expect(basisOf({ source: "ambassador", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Ambassador", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "ambassador", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
