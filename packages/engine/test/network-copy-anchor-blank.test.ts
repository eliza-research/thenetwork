import { describe, expect, test } from "vitest";
import { networkLeadBits } from "../src/packs/network/copy.ts";
describe("networkLeadBits blank anchor", () => {
  test("blank anchor labels fall back and trailing full stops are not doubled", () => {
    expect(networkLeadBits({ kind: "network_growth", anchor: { label: "  " } })?.[0]).toContain("looking for someone new.");
    expect(networkLeadBits({ kind: "network_growth", anchor: { label: "founders." } })?.[0]).toContain("looking for founders.");
    expect(networkLeadBits({ kind: "network_growth", anchor: { label: "founders" } })?.[0]).toContain("looking for founders.");
  });
});
