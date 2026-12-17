import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-backer-vouched", () => {
  test("eng-basis-backer-vouched", () => {
    expect(basisOf({ source: "backer", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Backer", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "backer", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
