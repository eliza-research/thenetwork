import { describe, expect, it } from "vitest";
import { buildMeetupIcs } from "../src/ics.ts";

const base = { uid: "meetup-1@thenetwork", dtstampMs: 1_700_000_000_000, startMs: 1_700_003_600_000, summary: "Coffee" };

describe("buildMeetupIcs blank location", () => {
  it("omits LOCATION when the location is blank, like a blank description", () => {
    const ics = buildMeetupIcs({ ...base, location: "  " });
    expect(ics).not.toContain("LOCATION:");
    expect(ics).toContain("SUMMARY:Coffee");
  });
  it("keeps a real location", () => {
    expect(buildMeetupIcs({ ...base, location: "Cafe, SoHo" })).toContain("LOCATION:Cafe\\, SoHo");
  });
});
