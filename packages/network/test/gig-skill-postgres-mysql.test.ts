import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("postgres and mysql read as gig skills like python, without the word developer", () => {
  expect(gig("postgres")).toMatchObject({ category: "dev_design", skills: ["postgres"] });
  expect(gig("postgresql")).toMatchObject({ category: "dev_design", skills: ["postgres"] });
  expect(gig("mysql")).toMatchObject({ category: "dev_design", skills: ["mysql"] });
  expect(gig("postgres and mysql")).toMatchObject({ category: "dev_design", skills: ["postgres", "mysql"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
