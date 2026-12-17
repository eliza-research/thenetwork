import { describe, expect, it } from "vitest";

import { friendsProbeText } from "../src/packs/friendship/copy.ts";

const ctx = (othersCount: number) => ({ lane: "social", kind: "group", when: "Saturday", othersCount });

describe("friendsProbeText", () => {
  it("does not invent another person when there are no others", () => {
    const text = friendsProbeText(ctx(0), "a walk", "trail running");
    expect(text).toBe("Up for a walk, Saturday? Want in? I'll confirm once it's set.");
    expect(text).not.toContain("one other person");
    expect(text).not.toContain("They're into");
  });

  it("reads a broken count as no others, not as one other person", () => {
    for (const othersCount of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(friendsProbeText(ctx(othersCount), "a walk")).not.toContain("one other person");
    }
  });

  it("keeps the one-other and many-others wording", () => {
    expect(friendsProbeText(ctx(1), "a walk")).toContain("with one other person");
    expect(friendsProbeText(ctx(3), "a walk")).toContain("with 3 others");
  });
});
