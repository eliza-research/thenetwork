import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("rescuetime timers and timedoctor timesheets read as ops gig skills like copywriter", () => {
  expect(gig("rescuetime")).toMatchObject({ category: "writing_ops", skills: ["rescuetime"] });
  expect(gig("rescuetime timers")).toMatchObject({ category: "writing_ops", skills: ["rescuetime"] });
  expect(gig("timedoctor")).toMatchObject({ category: "writing_ops", skills: ["timedoctor"] });
  expect(gig("rescuetime timesheets and timedoctor timers")).toMatchObject({ category: "writing_ops", skills: ["rescuetime", "timedoctor"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
});
