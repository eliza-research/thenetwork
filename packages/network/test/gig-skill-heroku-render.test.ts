import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("heroku and render.com read as gig skills like react, without the word developer", () => {
  expect(gig("heroku")).toMatchObject({ category: "dev_design", skills: ["heroku"] });
  expect(gig("render.com")).toMatchObject({ category: "dev_design", skills: ["render"] });
  expect(gig("render deployment")).toMatchObject({ category: "dev_design", skills: ["render"] });
  expect(gig("heroku and render hosting")).toMatchObject({ category: "dev_design", skills: ["heroku", "render"] });
  expect(gig("render deployments")).toMatchObject({ category: "dev_design", skills: ["render"] });
  expect(gig("render web services")).toMatchObject({ category: "dev_design", skills: ["render"] });
  expect(gig("render web service")).toMatchObject({ category: "dev_design", skills: ["render"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("render a verdict").skills).toBeUndefined();
});
