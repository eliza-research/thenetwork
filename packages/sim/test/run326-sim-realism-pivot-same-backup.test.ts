import { describe, expect, test } from "vitest";
import { evaluateWeatherAndClosurePivot } from "../src/realism/calibratedWorld.ts";

describe("sim-realism-pivot-same-backup", () => {
  test("sim-realism-pivot-same-backup", () => {
    const weather = { city: "sf", dayIndex: 0, condition: "clear", outdoorBlocked: false, transitFlakeDelta: 0 } as never;
    const same = evaluateWeatherAndClosurePivot({ primaryVenue: { id: "v1", weatherSensitive: false, status: "closed_permanent" }, backupVenue: { id: "v1", weatherSensitive: false, status: "active" }, weather, nowMs: 0, meetingStartMs: 0 });
    expect(same.shouldPivot).toBe(false);
    expect(same.cancelled).toBe(true);
    expect(same.resolvedVenueId).toBeNull();
    const other = evaluateWeatherAndClosurePivot({ primaryVenue: { id: "v1", weatherSensitive: false, status: "closed_permanent" }, backupVenue: { id: "v2", weatherSensitive: false, status: "active" }, weather, nowMs: 0, meetingStartMs: 0 });
    expect(other.resolvedVenueId).toBe("v2");
  });
});
