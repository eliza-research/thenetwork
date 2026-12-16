import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("sugarcrm pipelines and insightly contacts read as ops gig skills like copywriter", () => {
  expect(gig("sugarcrm")).toMatchObject({ category: "writing_ops", skills: ["sugarcrm"] });
  expect(gig("sugarcrm pipelines")).toMatchObject({ category: "writing_ops", skills: ["sugarcrm"] });
  expect(gig("insightly")).toMatchObject({ category: "writing_ops", skills: ["insightly"] });
  expect(gig("sugarcrm contacts and insightly campaigns")).toMatchObject({ category: "writing_ops", skills: ["sugarcrm", "insightly"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
});
