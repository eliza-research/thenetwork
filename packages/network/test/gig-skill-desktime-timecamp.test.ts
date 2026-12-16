import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("desktime timers and timecamp timesheets read as ops gig skills like copywriter", () => {
  expect(gig("desktime")).toMatchObject({ category: "writing_ops", skills: ["desktime"] });
  expect(gig("desktime timers")).toMatchObject({ category: "writing_ops", skills: ["desktime"] });
  expect(gig("timecamp")).toMatchObject({ category: "writing_ops", skills: ["timecamp"] });
  expect(gig("desktime timesheets and timecamp timers")).toMatchObject({ category: "writing_ops", skills: ["desktime", "timecamp"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
});
