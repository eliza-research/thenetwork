import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("desktime timers and timecamp timesheets read as ops gig skills like copywriter", () => {
  expect(gig("desktime")).toMatchObject({ category: "writing_ops", skills: ["desktime"] });
  expect(gig("desktime timers")).toMatchObject({ category: "writing_ops", skills: ["desktime"] });
  expect(gig("timecamp")).toMatchObject({ category: "writing_ops", skills: ["timecamp"] });
  expect(gig("desktime timesheets and timecamp timers")).toMatchObject({ category: "writing_ops", skills: ["desktime", "timecamp"] });
});

test("declined desktime/timecamp do not set the category either", () => {
  const helper = parseGigPosting("post a gig for a helper in Brooklyn, $50/hr, DeskTime timers not required");
  expect(helper.category).toBeUndefined();
  expect(helper.skills).toBeUndefined();
  const seeking = parseGigPosting("looking for a gig in Brooklyn, TimeCamp timesheets not required");
  expect(seeking.category).toBeUndefined();
  expect(seeking.skills).toBeUndefined();
  expect(gig("desktime timers not required").category).toBeUndefined();
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
});
