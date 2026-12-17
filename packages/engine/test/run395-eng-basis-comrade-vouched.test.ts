import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-comrade-vouched", () => {
  test("eng-basis-comrade-vouched", () => {
    expect(basisOf({ source: "comrade", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Comrade", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "comrade", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
