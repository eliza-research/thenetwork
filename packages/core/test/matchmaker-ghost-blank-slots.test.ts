import { describe, expect, test } from "vitest";
import { buildGhostOrFlakeScripts } from "../src/externalMatchmaker.ts";
describe("buildGhostOrFlakeScripts blank slots", () => {
  test("whitespace-only day and venue fall back", () => {
    const s = buildGhostOrFlakeScripts({
      dayLabel: " ", prospectFirstName: "Alex", memberFirstName: "Sam", venueName: "",
    });
    expect(s.midSetupNudgeToProspect).toContain("that day");
    expect(s.dayOfT12PingToProspect).toContain("the spot");
  });
  test("controls: real day and venue are used as-is", () => {
    const s = buildGhostOrFlakeScripts({
      dayLabel: "Saturday", prospectFirstName: "Alex", memberFirstName: "Sam", venueName: "Blue Bottle",
    });
    expect(s.midSetupNudgeToProspect).toContain("Saturday");
    expect(s.dayOfT12PingToProspect).toContain("Blue Bottle");
  });
});
