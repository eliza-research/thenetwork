import { describe, expect, it } from "vitest";
import { groupFeedbackAbsence } from "../src/reports.ts";
const attendees = [{ id: "maya" as never, names: ["Maya"] }, { id: "jon" as never, names: ["Jon"] }];
describe("groupFeedbackAbsence nobody else arrived", () => {
  it("attributes the absence to every attendee", () => {
    expect(groupFeedbackAbsence("Nobody else arrived", attendees)).toEqual(["maya", "jon"]);
    expect(groupFeedbackAbsence("No one else arrived.", attendees)).toEqual(["maya", "jon"]);
    expect(groupFeedbackAbsence("Nobody else came", attendees)).toEqual(["maya", "jon"]);
  });
  it("controls: an arrival is not an absence", () => {
    expect(groupFeedbackAbsence("Everyone else arrived", attendees)).toEqual([]);
  });
});
