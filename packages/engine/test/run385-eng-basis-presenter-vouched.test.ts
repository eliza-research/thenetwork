import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-presenter-vouched", () => {
  test("eng-basis-presenter-vouched", () => {
    expect(basisOf({ source: "presenter", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Presenter", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "presenter", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
