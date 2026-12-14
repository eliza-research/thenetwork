import { expect, test } from "vitest";
import { groupFeedbackAbsence } from "../src/reports.ts";

const attendees = [
  { id: "b", names: ["Ben", "Ben Ito"] },
  { id: "c", names: ["Cara", "Cara Li"] },
  { id: "d", names: ["Dan", "Dan May"] },
];

// A group check-in reply can join two absence clauses with "and" or a comma instead of
// splitting them into sentences; each named absence still identifies its member.
test("conjoined group absence clauses identify each missing member", () => {
  expect(groupFeedbackAbsence("Ben didn't show up and Cara never came.", attendees)).toEqual(["b", "c"]);
  expect(groupFeedbackAbsence("Ben didn't show up, Cara never came.", attendees)).toEqual(["b", "c"]);
  expect(groupFeedbackAbsence("Ben couldn't make it and Cara had to bail.", attendees)).toEqual(["b", "c"]);
  expect(groupFeedbackAbsence("Cara came and Ben didn't show up.", attendees)).toEqual(["b"]);
  expect(groupFeedbackAbsence("Ben didn't show up and Cara came.", attendees)).toEqual(["b"]);
  expect(groupFeedbackAbsence("Cara came, Ben didn't show up, and Dan never came.", attendees)).toEqual(["b", "d"]);
});

test("subject lists and unidentified absences keep their existing reading", () => {
  expect(groupFeedbackAbsence("Ben and Cara didn't show up.", attendees)).toEqual(["b", "c"]);
  expect(groupFeedbackAbsence("Ben, Cara and Dan didn't show up.", attendees)).toEqual(["b", "c", "d"]);
  expect(groupFeedbackAbsence("Ben didn't show up. Cara never came.", attendees)).toEqual(["b", "c"]);
  expect(groupFeedbackAbsence("Ben and some other people didn't come.", attendees)).toEqual([]);
  expect(groupFeedbackAbsence("Someone didn't show up.", attendees)).toEqual([]);
  expect(groupFeedbackAbsence("Ben and Cara came and Dan didn't show up.", attendees)).toEqual(["d"]);
});
