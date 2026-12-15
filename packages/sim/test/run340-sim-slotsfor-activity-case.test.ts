import { describe, expect, test } from "vitest";
import { slotsFor } from "../src/apps/friends/baselines.ts"; import { ACTIVITY_IDS } from "../src/apps/friends/persona.ts";

describe("sim-slotsfor-activity-case", () => {
  test("sim-slotsfor-activity-case", () => {
    const known = ACTIVITY_IDS[0]!; expect(slotsFor(` ${known.toUpperCase()} `)).toEqual(slotsFor(known)); expect(slotsFor(known).length).toBeGreaterThan(0);
    expect(slotsFor("no_such_activity")).toEqual([]);
  });
});
