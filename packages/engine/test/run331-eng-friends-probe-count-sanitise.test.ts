import { describe, expect, test } from "vitest";
import { friendsProbeText } from "../src/packs/friendship/copy.ts";

describe("eng-friends-probe-count-sanitise", () => {
  test("eng-friends-probe-count-sanitise", () => {
    expect(friendsProbeText({ lane: "friends", kind: "group", when: "Friday", othersCount: 2.5 }, "chess")).toContain("with 2 others"); expect(friendsProbeText({ lane: "friends", kind: "group", when: "Friday", othersCount: Number.NaN }, "chess")).toContain("one other person");
    expect(friendsProbeText({ lane: "friends", kind: "group", when: "Friday", othersCount: 3 }, "chess")).toContain("with 3 others");
  });
});
