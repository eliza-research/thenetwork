import { describe, expect, test } from "vitest";
import { networkLeadBits } from "../src/packs/network/copy.ts";

describe("networkLeadBits blank anchor label", () => {
  test("a blank label falls back to someone new", () => {
    expect(networkLeadBits({ kind: "network_growth", anchor: { label: "   " } })).toEqual([
      "You know a lot of people here, and the Network is looking for someone new.",
    ]);
    expect(networkLeadBits({ kind: "network_growth", anchor: {} })).toEqual([
      "You know a lot of people here, and the Network is looking for someone new.",
    ]);
  });

  test("a real label is trimmed and keeps one full stop", () => {
    expect(networkLeadBits({ kind: "network_growth", anchor: { label: "  a co-founder.  " } })).toEqual([
      "You know a lot of people here, and the Network is looking for a co-founder.",
    ]);
    expect(networkLeadBits({ kind: "second_encounter", anchor: { label: "a co-founder" } })).toBeUndefined();
  });
});
