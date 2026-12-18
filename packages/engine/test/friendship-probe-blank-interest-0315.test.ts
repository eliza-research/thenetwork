import { describe, expect, test } from "vitest";
import { friendshipProbeText } from "../src/packs/friendship/copy.ts";

describe("friendshipProbeText blank interest and area", () => {
  test("whitespace-only interest and area add no phrase", () => {
    const text = friendshipProbeText({ lane: "social", kind: "probe", when: "Saturday", othersCount: 1 }, "coffee", "   ", "  ");
    expect(text).toBe("Up for coffee with one other person, Saturday? I'll only share who it is if you both say yes.");
  });

  test("a stated interest and area are trimmed and kept", () => {
    const text = friendshipProbeText({ lane: "social", kind: "probe", when: "Saturday", othersCount: 1 }, "coffee", " chess. ", " Brooklyn ");
    expect(text).toContain("Saturday near Brooklyn?");
    expect(text).toContain("They're into chess.");
  });
});
