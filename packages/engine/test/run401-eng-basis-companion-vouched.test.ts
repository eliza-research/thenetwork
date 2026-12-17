import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-companion-vouched", () => {
  test("eng-basis-companion-vouched", () => {
    expect(basisOf({ source: "companion", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Companion", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "companion", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
    expect(basisOf({ source: "companions", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "companion-app", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "companion", provenance: "inferred", confidence: 1 })).toBe("inferred");
    expect(basisOf({ provenance: "vouched", inferred: true, confidence: 1 })).toBe("inferred");
  });
});
