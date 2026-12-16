import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("clockify timers and hubstaff timesheets read as ops gig skills like copywriter", () => {
  expect(gig("clockify")).toMatchObject({ category: "writing_ops", skills: ["clockify"] });
  expect(gig("clockify timers")).toMatchObject({ category: "writing_ops", skills: ["clockify"] });
  expect(gig("hubstaff")).toMatchObject({ category: "writing_ops", skills: ["hubstaff"] });
  expect(gig("clockify timesheets and hubstaff timers")).toMatchObject({ category: "writing_ops", skills: ["clockify", "hubstaff"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
});
