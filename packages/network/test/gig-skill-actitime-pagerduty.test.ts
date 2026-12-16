import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("actitime timers and pagerduty schedules read as ops gig skills like copywriter", () => {
  expect(gig("actitime")).toMatchObject({ category: "writing_ops", skills: ["actitime"] });
  expect(gig("actitime timers")).toMatchObject({ category: "writing_ops", skills: ["actitime"] });
  expect(gig("pagerduty")).toMatchObject({ category: "writing_ops", skills: ["pagerduty"] });
  expect(gig("actitime timesheets and pagerduty schedules")).toMatchObject({ category: "writing_ops", skills: ["actitime", "pagerduty"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
  expect(gig("actitime timers not required").category).toBeUndefined();
  expect(gig("actitime timers not required").skills).toBeUndefined();
  expect(gig("rejected pagerduty schedules").category).toBeUndefined();
  expect(gig("rejected pagerduty schedules").skills).toBeUndefined();
});
