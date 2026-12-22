import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("extractTagsDeterministic waived requirement", () => {
  it("does not negate the activity after 'no partner/experience needed'", () => {
    for (const [text, tagId] of [
      ["No partner needed for tennis social", "interest:tennis"],
      ["No experience needed for bouldering", "interest:bouldering"],
      ["No booking needed for trivia night", "event_type:trivia_night"],
      ["Partner not needed for tennis social", "interest:tennis"],
    ] as const) {
      const { tags } = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
      expect(tags.find(t => t.tagId === tagId)).toMatchObject({ polarity: "has", filterMode: "soft" });
    }
  });

  it("does not harden the activity after 'no partner required'", () => {
    const { tags } = extractTagsDeterministic("No partner required for salsa dancing", {
      lane: "Friend",
      isMinor: false,
    });
    expect(tags.find(t => t.tagId === "interest:dancing")).toMatchObject({
      polarity: "has",
      filterMode: "soft",
    });
  });

  it("does not negate the activity when the waived requirement follows it", () => {
    for (const [text, tagId] of [
      ["No tennis experience needed", "interest:tennis"],
      ["No bouldering experience required", "interest:bouldering"],
      ["No prior tennis experience needed", "interest:tennis"],
    ] as const) {
      const { tags } = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
      expect(tags.find(t => t.tagId === tagId)).toMatchObject({ polarity: "has", filterMode: "soft" });
    }
  });

  it("still negates a directly refused activity", () => {
    for (const text of ["No tennis for me", "No tennis needed, just hiking", "No tennis required"]) {
      const { tags } = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
      expect(tags.find(t => t.tagId === "interest:tennis")?.polarity).toBe("avoids");
    }
  });
});
