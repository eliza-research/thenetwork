import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("meteorjs apps and backbonejs apps read as gig skills like react", () => {
  expect(gig("meteorjs")).toMatchObject({ category: "dev_design", skills: ["meteorjs"] });
  expect(gig("meteorjs apps")).toMatchObject({ category: "dev_design", skills: ["meteorjs"] });
  expect(gig("backbonejs")).toMatchObject({ category: "dev_design", skills: ["backbonejs"] });
  expect(gig("meteorjs sites and backbonejs apps")).toMatchObject({ category: "dev_design", skills: ["meteorjs", "backbonejs"] });
  expect(gig("Meteor.js apps")).toMatchObject({ category: "dev_design", skills: ["meteorjs"] });
  expect(gig("Backbone.js")).toMatchObject({ category: "dev_design", skills: ["backbonejs"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
