import { describe, expect, test } from "vitest";
import { friendshipProbeText } from "../src/packs/friendship/copy.ts";

const ctx = (othersCount: number) => ({ lane: "friendship", kind: "group", when: "Saturday", othersCount });

describe("friendshipProbeText others count", () => {
  test("a fractional count reads as the whole people it names", () => {
    expect(friendshipProbeText(ctx(2.9), "a walk")).toContain("with 2 others");
  });
  test("a non-finite or negative count does not invent a group size", () => {
    expect(friendshipProbeText(ctx(NaN), "a walk")).toContain("one other person");
    expect(friendshipProbeText(ctx(-3), "a walk")).toContain("one other person");
  });
});
