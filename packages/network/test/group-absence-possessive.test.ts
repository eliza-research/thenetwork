import { describe, expect, test } from "vitest";
import { groupFeedbackAbsence } from "../src/reports.ts";
const attendees = [{ id: "maya" as never, names: ["Maya"] }, { id: "jon" as never, names: ["Jon"] }];
describe("groupFeedbackAbsence possessive subject", () => {
  test("Maya's a no-show attributes to Maya", () => {
    expect(groupFeedbackAbsence("Maya's a no-show", attendees)).toEqual(["maya"]);
    expect(groupFeedbackAbsence("Maya never came", attendees)).toEqual(["maya"]);
    expect(groupFeedbackAbsence("Priya's a no-show", attendees)).toEqual([]);
  });
});
