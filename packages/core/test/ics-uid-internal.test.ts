import { describe, expect, it } from "vitest";
import { buildMeetupIcs } from "../src/ics.ts";
describe("buildMeetupIcs uid", () => {
  it("replaces an internal id uid with the placeholder", () => {
    const startMs = Date.UTC(2026, 10, 1, 14);
    const ics = buildMeetupIcs({ uid: "mem_abc123", dtstampMs: startMs, startMs, summary: "Coffee", location: "Cafe" });
    expect(ics).toContain("UID:meetup@thenetwork.invalid");
    expect(ics).not.toContain("mem_abc123");
    const ok = buildMeetupIcs({ uid: "meetup-42@example.com", dtstampMs: startMs, startMs, summary: "Coffee", location: "Cafe" });
    expect(ok).toContain("UID:meetup-42@example.com");
  });
});
