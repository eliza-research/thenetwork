import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("express.js and nestjs read as gig skills like react", () => {
  expect(gig("express.js")).toMatchObject({ category: "dev_design", skills: ["express"] });
  expect(gig("node express")).toMatchObject({ category: "dev_design", skills: ["express"] });
  expect(gig("nestjs")).toMatchObject({ category: "dev_design", skills: ["nestjs"] });
  expect(gig("express api and nest.js")).toMatchObject({ category: "dev_design", skills: ["express", "nestjs"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("express delivery driver").skills).toBeUndefined();
});
