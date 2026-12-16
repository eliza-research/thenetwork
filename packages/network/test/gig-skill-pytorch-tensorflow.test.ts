import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("pytorch and tensorflow read as gig skills like python, without the word developer", () => {
  expect(gig("pytorch")).toMatchObject({ category: "dev_design", skills: ["pytorch"] });
  expect(gig("tensorflow")).toMatchObject({ category: "dev_design", skills: ["tensorflow"] });
  expect(gig("pytorch and tensorflow")).toMatchObject({ category: "dev_design", skills: ["pytorch", "tensorflow"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
