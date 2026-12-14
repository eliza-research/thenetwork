import { describe, expect, test } from "vitest";
import { networkLeadBits } from "../src/packs/network/copy.ts";

describe("eng-network-lead-blank-label", () => {
  test("eng-network-lead-blank-label", () => {
    expect(networkLeadBits({ kind: "network_growth", anchor: { label: "  " } })?.[0]).toContain("someone new");
    expect(networkLeadBits({ kind: "network_growth", anchor: { label: "a chef" } })?.[0]).toContain("a chef");
  });
});
