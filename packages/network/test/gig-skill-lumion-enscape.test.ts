import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("lumion and enscape read as gig skills like figma", () => {
  expect(gig("lumion")).toMatchObject({ category: "dev_design", skills: ["lumion"] });
  expect(gig("lumion renders")).toMatchObject({ category: "dev_design", skills: ["lumion"] });
  expect(gig("enscape")).toMatchObject({ category: "dev_design", skills: ["enscape"] });
  expect(gig("lumion and enscape renders")).toMatchObject({ category: "dev_design", skills: ["lumion", "enscape"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
});
