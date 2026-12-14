import { describe, expect, test } from "vitest";
import { toNetworkReason } from "../src/apps.ts";

describe("toNetworkReason code spelling", () => {
  test("a capitalised, padded or hyphenated reason code names the same reason", () => {
    expect(toNetworkReason("slop", "SAFETY_CONCERN")).toEqual({ reason: "safety", note: "[safety_concern]" });
    expect(toNetworkReason("slop", " safety-concern ")).toEqual({ reason: "safety", note: "[safety_concern]" });
    expect(toNetworkReason("peon", "Not Qualified", "x")).toEqual({ reason: "weak_reason", note: "[not_qualified] x" });
    expect(toNetworkReason("ntwrk", "TONE")).toEqual({ reason: "tone" });
  });

  test("an unknown or other-app code is still refused", () => {
    expect(toNetworkReason("ntwrk", "PREFERENCE_MISMATCH")).toBeUndefined();
    expect(toNetworkReason("slop", "not-qualified")).toBeUndefined();
    expect(toNetworkReason("slop", "bogus")).toBeUndefined();
    expect(toNetworkReason("slop", "safety_concern", " note ")).toEqual({ reason: "safety", note: "[safety_concern] note" });
  });
});
