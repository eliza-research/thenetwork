import { describe, expect, test } from "vitest";
import { toBanditTrack } from "../src/bandit.ts";

describe("toBanditTrack", () => {
  test("a capitalised or padded track name is the track it names", () => {
    expect(toBanditTrack("street_fliering")).toBe("street_fliering");
    expect(toBanditTrack("Street_Fliering")).toBe("street_fliering");
    expect(toBanditTrack("  creator_video  ")).toBe("creator_video");
    expect(toBanditTrack("COLD_EMAIL")).toBe("cold_email");
    expect(toBanditTrack("not_a_track")).toBe("organic_play");
  });
});
