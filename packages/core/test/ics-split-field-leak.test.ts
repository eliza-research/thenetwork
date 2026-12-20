import { describe, expect, it } from "vitest";
import { checkMeetupIcsLeaks } from "../src/ics.ts";

describe("checkMeetupIcsLeaks split across fields", () => {
  it("blocks an internal id split between the summary and the location", () => {
    expect(checkMeetupIcsLeaks({ summary: "Coffee mem_ab", location: "c12345 cafe" })).toContain("internal:id");
    expect(checkMeetupIcsLeaks({ summary: "Coffee mem_", location: "abc123 cafe" })).toContain("internal:id");
  });

  it("still allows ordinary summary, location and description fields", () => {
    expect(checkMeetupIcsLeaks({ summary: "Coffee", location: "Cafe", description: "See you there" })).toEqual([]);
  });
});
