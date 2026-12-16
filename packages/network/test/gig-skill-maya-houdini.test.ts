import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("autodesk maya and houdini fx read as gig skills like figma", () => {
  expect(gig("autodesk maya")).toMatchObject({ category: "dev_design", skills: ["maya"] });
  expect(gig("maya 3d")).toMatchObject({ category: "dev_design", skills: ["maya"] });
  expect(gig("houdini fx")).toMatchObject({ category: "dev_design", skills: ["houdini"] });
  expect(gig("maya animation and houdini simulation")).toMatchObject({ category: "dev_design", skills: ["maya", "houdini"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("maya").skills).toBeUndefined();
  expect(gig("a houdini escape artist").skills).toBeUndefined();
});
