import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (members: unknown) => ({ type: "gate_reason", at: 0, payload: { members, reason: "no_venue" } }) as never;
describe("gate-reason members in event lines", () => {
  test("the same member listed twice is named once", () => {
    const e = describeEvent(row(["m1", "m1", "m2"]), id => ({ m1: "Ana", m2: "Bo" })[id] ?? id);
    expect(e.text).toBe("Engine proposal for Ana + Bo not started: no venue");
  });
});
