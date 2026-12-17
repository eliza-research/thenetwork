import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-host-vouched", () => {
  test("eng-basis-host-vouched", () => {
    expect(basisOf({ source: "host", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Host", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "host", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
