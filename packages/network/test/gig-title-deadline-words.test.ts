import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a deadline after the gig role is not part of the title", () => {
  expect(parseGigPosting("post a gig: need a photographer by Friday in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("post a gig: need a photographer next week in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("post a gig: need a photographer before Saturday in Brooklyn, $50/hr").title).toBe("photographer");
});

test("existing gig titles are unchanged", () => {
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("post a gig: need a photographer this weekend in Brooklyn, $50/hr")).toMatchObject({ title: "photographer", turnaround: "this_week" });
  expect(parseGigPosting("looking for a photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("post a gig: need a photographer next month in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("post a gig: need a senior next-gen designer in Brooklyn, $50/hr").title).toBe("senior next-gen designer");
  expect(parseGigPosting("post a gig: need a lead next.js developer in Brooklyn, $50/hr").title).toBe("lead next.js developer");
});

test("within, asap, and urgently deadlines are not part of the title", () => {
  expect(parseGigPosting("need a photographer within 2 days in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("need a photographer ASAP in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("need a photographer urgently in Brooklyn, $50/hr").title).toBe("photographer");
});
