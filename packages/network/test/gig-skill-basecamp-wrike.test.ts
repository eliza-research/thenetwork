import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("basecamp projects and wrike projects read as ops gig skills like copywriter", () => {
  expect(gig("basecamp")).toMatchObject({ category: "writing_ops", skills: ["basecamp"] });
  expect(gig("basecamp projects")).toMatchObject({ category: "writing_ops", skills: ["basecamp"] });
  expect(gig("wrike")).toMatchObject({ category: "writing_ops", skills: ["wrike"] });
  expect(gig("basecamp workspaces and wrike projects")).toMatchObject({ category: "writing_ops", skills: ["basecamp", "wrike"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
});
