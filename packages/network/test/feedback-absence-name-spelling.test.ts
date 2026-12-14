import { describe, expect, test } from "vitest";
import { directFeedbackAbsence, groupFeedbackAbsence } from "../src/reports.ts";

describe("feedback absence name spelling", () => {
  test("a direct absence names the counterpart without the accent", () => {
    expect(directFeedbackAbsence("Jose flaked on me", ["José"])).toBe(true);
    expect(directFeedbackAbsence("Mary Jane bailed on me", ["Mary-Jane"])).toBe(true);
    expect(directFeedbackAbsence("OBrien flaked on me", ["O'Brien"])).toBe(true);
  });

  test("a group absence resolves the unaccented name to the roster member", () => {
    const attendees = [
      { id: "m1", names: ["José"] },
      { id: "m2", names: ["Ana"] },
    ];
    expect(groupFeedbackAbsence("Jose never showed up", attendees)).toEqual(["m1"]);
  });

  test("a folded name shared by two attendees stays unresolved", () => {
    const attendees = [
      { id: "m1", names: ["José"] },
      { id: "m2", names: ["Jose"] },
    ];
    expect(groupFeedbackAbsence("Jose never showed up", attendees)).toEqual([]);
  });

  test("a different name is still not the counterpart", () => {
    expect(directFeedbackAbsence("Josef flaked on me", ["José"])).toBe(false);
    expect(directFeedbackAbsence("Ana flaked on me", ["José"])).toBe(false);
  });
});
