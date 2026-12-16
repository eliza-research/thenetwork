import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("unity, blender, and photoshop read as gig skills like figma, without the word developer", () => {
  expect(gig("unity game")).toMatchObject({ category: "dev_design", skills: ["unity"] });
  expect(gig("blender artist")).toMatchObject({ category: "dev_design", skills: ["blender"] });
  expect(gig("photoshop")).toMatchObject({ category: "dev_design", skills: ["photoshop"] });
  expect(gig("unity game and photoshop").skills).toEqual(["unity", "photoshop"]);
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("kitchen blender repair").skills).toBeUndefined();
  expect(gig("community unity event").skills).toBeUndefined();
});
