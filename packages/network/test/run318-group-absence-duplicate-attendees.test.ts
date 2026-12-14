import { describe, expect, test } from "vitest";
import { groupFeedbackAbsence } from "../src/reports.ts";

describe("group-absence-duplicate-attendees", () => {
  test("group-absence-duplicate-attendees", () => {
    const attendees = [{ id: "m1", names: ["Ana"] }, { id: "m1", names: ["Ana"] }, { id: "m2", names: ["Ben"] }];
    expect(groupFeedbackAbsence("nobody else came", attendees)).toEqual(["m1", "m2"]);
    expect(groupFeedbackAbsence("Ana did not come", attendees.slice(1))).toEqual(["m1"]);
  });
});
