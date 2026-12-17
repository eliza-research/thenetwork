import { describe, expect, it } from "vitest";
import { formatExternalFlakeRecovery } from "../src/copy.ts";

describe("formatExternalFlakeRecovery whitespace opts", () => {
  it("whitespace-only activity/venue are omitted like absent opts", () => {
    expect(formatExternalFlakeRecovery({ activity: "  ", venue: " " })).toContain("tonight's external RSVPs flaked");
    expect(formatExternalFlakeRecovery({ activity: " trivia ", venue: " " })).toContain("external RSVPs for trivia flaked");
  });
  it("normal opts are unchanged", () => {
    expect(formatExternalFlakeRecovery({ activity: "trivia", venue: "the hall" })).toContain("external RSVPs for trivia at the hall flaked");
  });
});
