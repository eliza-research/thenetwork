import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("gimp graphics and inkscape read as creative gig skills like graphic design", () => {
  expect(gig("gimp image")).toMatchObject({ category: "creative", skills: ["gimp"] });
  expect(gig("gimp graphics")).toMatchObject({ category: "creative", skills: ["gimp"] });
  expect(gig("inkscape")).toMatchObject({ category: "creative", skills: ["inkscape"] });
  expect(gig("gimp graphics and inkscape vectors")).toMatchObject({ category: "creative", skills: ["gimp", "inkscape"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("graphic design")).toMatchObject({ category: "creative", skills: ["design"] });
  expect(gig("gimp").skills).toBeUndefined();
});
