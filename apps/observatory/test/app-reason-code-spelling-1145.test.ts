import { describe, expect, test } from "vitest";
import { appReason, toNetworkReason } from "../src/apps.ts";

describe("appReason code spelling", () => {
  test("a padded or capitalised code resolves to the app's reason and its base code", () => {
    expect(appReason("love", " Safety_Concern ")?.base).toBe("safety");
    expect(toNetworkReason("love", " SAFETY_CONCERN ", " note ")).toEqual({ reason: "safety", note: "[safety_concern] note" });
    expect(appReason("love", "   ")).toBeUndefined();
  });
});
