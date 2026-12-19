import { describe, expect, test } from "vitest";
import { networkProbeText } from "../src/packs/network/copy.ts";

const ctx = { lane: "social", kind: "probe", when: "Saturday", othersCount: 1, contributor: false };

describe("networkProbeText blank inserts", () => {
  test("whitespace-only interest, area and mutual add no phrase", () => {
    expect(networkProbeText({ ...ctx, mutual: "   " }, "coffee", "   ", "  "))
      .toBe("Up for meeting someone around coffee, Saturday? I'll only share who it is if you both say yes.");
  });

  test("stated interest, area and mutual are trimmed and kept", () => {
    const text = networkProbeText({ ...ctx, mutual: " Sam " }, "coffee", " chess. ", " Brooklyn ");
    expect(text).toContain("a friend of Sam around coffee, Saturday near Brooklyn?");
    expect(text).toContain("They're into chess.");
  });
});
