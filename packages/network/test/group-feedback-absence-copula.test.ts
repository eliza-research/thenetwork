import { describe, expect, it } from "vitest";
import { groupFeedbackAbsence } from "../src/reports.ts";

const attendees = [
  { id: "maya" as never, names: ["Maya"] },
  { id: "jon" as never, names: ["Jon"] },
  { id: "sam" as never, names: ["Sam"] },
];

describe("group feedback absence stated with a copula or both", () => {
  it("attributes a copula no-show to the named member", () => {
    expect(groupFeedbackAbsence("Maya was a no-show", attendees)).toEqual(["maya"]);
    expect(groupFeedbackAbsence("Jon is a no-show", attendees)).toEqual(["jon"]);
    expect(groupFeedbackAbsence("Maya was a no show", attendees)).toEqual(["maya"]);
  });

  it("attributes a both statement to both named members", () => {
    expect(groupFeedbackAbsence("Both Maya and Jon no-showed", attendees)).toEqual(["maya", "jon"]);
    expect(groupFeedbackAbsence("Maya and Jon both never came", attendees)).toEqual(["maya", "jon"]);
    expect(groupFeedbackAbsence("Both Maya and Jon stood me up", attendees)).toEqual(["maya", "jon"]);
  });

  it("keeps the forms that already worked", () => {
    expect(groupFeedbackAbsence("Maya never came", attendees)).toEqual(["maya"]);
    expect(groupFeedbackAbsence("Maya and Jon didn't show up", attendees)).toEqual(["maya", "jon"]);
  });

  it("does not attribute an unnamed or unknown absence", () => {
    expect(groupFeedbackAbsence("Someone was a no-show", attendees)).toEqual([]);
    expect(groupFeedbackAbsence("Maya and Priya were a no-show", attendees)).toEqual([]);
  });
});
