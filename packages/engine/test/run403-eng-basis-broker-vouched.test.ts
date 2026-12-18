import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-broker-vouched", () => {
  test("eng-basis-broker-vouched", () => {
    expect(basisOf({ source: "broker", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Broker", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "broker", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
