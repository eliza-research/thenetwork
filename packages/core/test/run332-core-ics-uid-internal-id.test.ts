import { describe, expect, test } from "vitest";
import { buildMeetupIcs, checkMeetupIcsLeaks } from "../src/ics.ts";

describe("core-ics-uid-internal-id", () => {
  test("core-ics-uid-internal-id", () => {
    expect(checkMeetupIcsLeaks({ summary: "Coffee", uid: "mem_abc123@thenetwork.invalid" })).toContain("internal:id"); expect(() => buildMeetupIcs({ uid: "mem_abc123@thenetwork.invalid", dtstampMs: 1000000000000, startMs: 1000003600000, summary: "Coffee", location: "Cafe" })).toThrow(/leak check/);
    expect(checkMeetupIcsLeaks({ summary: "Coffee", uid: "meetup-1@thenetwork.invalid" })).toEqual([]); expect(buildMeetupIcs({ uid: "meetup-1@thenetwork.invalid", dtstampMs: 1000000000000, startMs: 1000003600000, summary: "Coffee", location: "Cafe" })).toContain("UID:meetup-1@thenetwork.invalid");
  });
});
