import { describe, expect, test } from "vitest";
import { friendsProbeText } from "../src/packs/friendship/copy.ts";

describe("friendsProbeText blank slots", () => {
  test("blank slots fall back or drop, real slots are kept", () => {
    const blank = friendsProbeText({ lane: "social", kind: "group", when: " ", othersCount: 1 }, " ", " ", " ");
    expect(blank).toContain("Up for an activity together with one other person, soon?");
    expect(blank).not.toContain("They're into .");
    expect(friendsProbeText({ lane: "social", kind: "group", when: "Friday", othersCount: 1 }, "a run", "trail running", "the park"))
      .toContain("Up for a run with one other person, Friday near the park? They're into trail running.");
  });
});
