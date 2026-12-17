import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-connector-vouched", () => {
  test("eng-basis-connector-vouched", () => {
    expect(basisOf({ source: "connector", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Connector", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "connector", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
