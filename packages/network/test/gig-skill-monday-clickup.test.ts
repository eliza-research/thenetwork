import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("monday.com and clickup read as writing_ops gig skills like data entry", () => {
  expect(gig("monday.com")).toMatchObject({ category: "writing_ops", skills: ["monday"] });
  expect(gig("monday workspace")).toMatchObject({ category: "writing_ops", skills: ["monday"] });
  expect(gig("clickup")).toMatchObject({ category: "writing_ops", skills: ["clickup"] });
  expect(gig("monday boards and clickup")).toMatchObject({ category: "writing_ops", skills: ["monday", "clickup"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("monday morning help").skills).toBeUndefined();
});
