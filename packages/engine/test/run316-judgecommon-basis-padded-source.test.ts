import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("judgecommon-basis-padded-source", () => {
  test("judgecommon-basis-padded-source", () => {
    expect(basisOf({ provenance: "said", confidence: 1, source: " chat " })).toBe("stated");
  });
});
