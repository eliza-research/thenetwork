import { describe, expect, test } from "vitest";
import { groupFeedbackAbsence } from "../src/reports.ts";

describe("net-group-absence-duplicate-attendees", () => {
  test("net-group-absence-duplicate-attendees", () => {
    const attendees = [{ id: "a", names: ["Ana"] }, { id: "a", names: ["Ana"] }, { id: "b", names: ["Bo"] }] as never;
    expect(groupFeedbackAbsence("nobody else came", attendees)).toEqual(["a", "b"]);
    expect(groupFeedbackAbsence("Ana never showed", attendees)).toEqual([]);
  });
});
