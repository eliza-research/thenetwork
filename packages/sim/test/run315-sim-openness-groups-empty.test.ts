import { describe, expect, test } from "vitest";
import { opennessGroups } from "../src/apps/friends/gates.ts";

describe("sim-openness-groups-empty", () => {
  test("sim-openness-groups-empty", () => {
    expect(opennessGroups([]).pass).toBe(false);
  });
});
