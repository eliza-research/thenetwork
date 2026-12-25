import { describe, expect, it } from "vitest";
import { buildMeetupIcs } from "../src/ics.ts";

describe("ics SEQUENCE bounds", () => {
  it("clamps a revision counter past the RFC 5545 INTEGER maximum", () => {
    const startMs = 1_700_000_000_000;
    const base = { uid: "meetup-1", dtstampMs: startMs, startMs, summary: "Coffee", location: "Cafe" };
    expect(buildMeetupIcs({ ...base, sequence: 2_147_483_648 })).toContain("SEQUENCE:2147483647");
    expect(buildMeetupIcs({ ...base, sequence: Number.MAX_SAFE_INTEGER })).toContain("SEQUENCE:2147483647");
    expect(buildMeetupIcs({ ...base, sequence: 7 })).toContain("SEQUENCE:7");
  });
});
