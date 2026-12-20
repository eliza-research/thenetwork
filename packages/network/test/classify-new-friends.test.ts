import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

describe("classify new friends intent (#25080)", () => {
  test("opens new_friendship for bare and wish-framed 'new friends' as well as 'new friendship'", () => {
    const positive = [
      "I could use new friends",
      "Could use some new friends around Brooklyn",
      "Just moved here. New friends would be great",
      "New friends",
      "New friends!",
      "New friends in Brooklyn",
      "Open to new friends",
      "Here for new friends",
      "Down for new friends",
      "I'd love some new friends",
      "Looking for new friendship",
      "Always open to new friendships",
    ];
    for (const text of positive) {
      const out = extractProfile(text);
      expect(out.desireIds, text).toContain("new_friendship");
    }
  });

  test("does not trigger new_friendship on past updates, third-party wishes, or negations", () => {
    const nonWants = [
      "I made some new friends at work",
      "I met new friends at the climbing gym last week",
      "Had dinner with new friends on Friday",
      "My sister could use new friends",
      "My sister is here for new friends",
      "My brother would love new friends",
      "She could use new friends",
      "She's open to new friends",
      "He is open to new friends",
      "They are down for new friends",
    ];
    for (const text of nonWants) {
      const out = extractProfile(text);
      expect(out.desireIds, text).not.toContain("new_friendship");
    }

    const negated = [
      "I don't want new friends",
      "I'm not open to new friends right now",
      "New friends aren't what I'm looking for",
    ];
    for (const text of negated) {
      const out = extractProfile(text);
      expect(out.desireIds, text).not.toContain("new_friendship");
      expect(out.notWanted, text).toContain("new_friendship");
    }
  });
});
