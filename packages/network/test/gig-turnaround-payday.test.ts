import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a payday or same-day experience phrase is not the gig turnaround", () => {
  const cases: Array<[string, string | undefined]> = [
    ["payday tomorrow, event Saturday", "this_week"],
    ["pay day tomorrow, event Saturday", "this_week"],
    ["paycheck tomorrow, event Saturday", "this_week"],
    ["payroll tomorrow, event Saturday", "this_week"],
    ["same-day delivery experience, event Saturday", "this_week"],
    ["same-day customer service experience, event Saturday", "this_week"],
    ["experience with same-day deliveries, event Saturday", "this_week"],
    ["experience with same-day delivery, event Saturday", "this_week"],
    ["worked same-day gigs before, event Saturday", "this_week"],
    ["worked same-day events before, event next month", undefined],
    ["deposit due today, event Saturday", "this_week"],
    ["invoice due today, event Saturday", "this_week"],
    ["deposit due tomorrow, event Saturday", "this_week"],
    ["invoice due tomorrow, event Saturday", "this_week"],
    ["balance due tomorrow, event Saturday", "this_week"],
    ["today", "same_day"],
    ["tomorrow", "48h"],
  ];
  for (const [phrase, expected] of cases)
    expect(parseGigPosting(`need a bartender in Brooklyn, $50/hr, ${phrase}`).turnaround, phrase).toBe(expected);
});
