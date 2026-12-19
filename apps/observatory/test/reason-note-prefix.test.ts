import { describe, expect, test } from "vitest";
import { toNetworkReason } from "../src/apps.ts";

describe("toNetworkReason note prefix", () => {
  test("a note already carrying its app code is not prefixed twice", () => {
    expect(toNetworkReason("love", "preference_mismatch", "[preference_mismatch] not her type"))
      .toEqual({ reason: "weak_reason", note: "[preference_mismatch] not her type" });
  });
  test("a fresh note still gains the prefix, and a base code gains none", () => {
    expect(toNetworkReason("love", "preference_mismatch", "not her type"))
      .toEqual({ reason: "weak_reason", note: "[preference_mismatch] not her type" });
    expect(toNetworkReason("love", "weak_reason", "thin")).toEqual({ reason: "weak_reason", note: "thin" });
  });
});
