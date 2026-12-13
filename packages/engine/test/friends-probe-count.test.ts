import { describe, expect, test } from "vitest";
import { friendsProbeText } from "../src/packs/friendship/copy.ts";

describe("friendsProbeText others count", () => {
  test("fractional counts floor and non-finite falls back", () => {
    const base = { lane: "social", kind: "group", when: "Saturday" };
    expect(friendsProbeText({ ...base, othersCount: 2.5 }, "coffee")).toContain("with 2 others");
    expect(friendsProbeText({ ...base, othersCount: Number.POSITIVE_INFINITY }, "coffee")).toContain("one other person");
    expect(friendsProbeText({ ...base, othersCount: 3 }, "coffee")).toContain("with 3 others");
  });
});
