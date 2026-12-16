import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("everhour timers and timeular timesheets read as ops gig skills like copywriter", () => {
  expect(gig("everhour")).toMatchObject({ category: "writing_ops", skills: ["everhour"] });
  expect(gig("everhour timers")).toMatchObject({ category: "writing_ops", skills: ["everhour"] });
  expect(gig("timeular")).toMatchObject({ category: "writing_ops", skills: ["timeular"] });
  expect(gig("everhour timesheets and timeular timers")).toMatchObject({ category: "writing_ops", skills: ["everhour", "timeular"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
});
