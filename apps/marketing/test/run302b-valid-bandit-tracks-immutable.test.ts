import { describe, expect, test } from "vitest";
import { toBanditTrack, VALID_BANDIT_TRACKS } from "../src/bandit.ts";

describe("valid bandit tracks are immutable", () => {
  test("tracks cannot be added or removed through the export", () => {
    expect(() => (VALID_BANDIT_TRACKS as Set<string>).add("paid_search")).toThrow();
    expect(() => (VALID_BANDIT_TRACKS as Set<string>).delete("cold_email")).toThrow();
    expect(VALID_BANDIT_TRACKS.has("paid_search")).toBe(false);
    expect(toBanditTrack("cold_email")).toBe("cold_email");
    expect(toBanditTrack("paid_search")).toBe("organic_play");
  });
});
