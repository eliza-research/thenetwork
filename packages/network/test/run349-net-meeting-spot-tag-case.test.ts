import { describe, expect, test } from "vitest";
import { meetingSpot } from "../src/geo.ts";

describe("net-meeting-spot-tag-case", () => {
  test("net-meeting-spot-tag-case", () => {
    const spot = meetingSpot(["Upper West Side"], undefined, [" Running "]);
    expect(spot?.venue.tags).toContain("running");
    expect(meetingSpot(["Midtown"], undefined, [])?.venue).toBeDefined();
  });
});
