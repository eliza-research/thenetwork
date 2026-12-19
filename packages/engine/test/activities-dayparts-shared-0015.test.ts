import { describe, expect, test } from "vitest";
import { activityById } from "../src/packs/network/activities.ts";

describe("activity dayparts", () => {
  test("activities built from the same dayparts list do not share it", () => {
    const hike = activityById.get("day_hike")!;
    const ride = activityById.get("group_ride")!;
    expect(hike.dayparts).toEqual(["weekend_day"]);
    expect(ride.dayparts).toEqual(["weekend_day"]);
    expect(hike.dayparts).not.toBe(ride.dayparts);
    const show = activityById.get("live_show")!;
    const jazz = activityById.get("jazz_night")!;
    expect(show.dayparts).toEqual(jazz.dayparts);
    expect(show.dayparts).not.toBe(jazz.dayparts);
  });

  test("default dayparts are unchanged", () => {
    expect(activityById.get("bouldering")!.dayparts).toEqual(["weekday_evening", "weekend_day", "weekend_evening"]);
  });
});
