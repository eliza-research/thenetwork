import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("onshape and rhino 3d read as gig skills like figma, without the word designer", () => {
  expect(gig("onshape")).toMatchObject({ category: "dev_design", skills: ["onshape"] });
  expect(gig("rhino 3d")).toMatchObject({ category: "dev_design", skills: ["rhino_3d"] });
  expect(gig("rhino3d")).toMatchObject({ category: "dev_design", skills: ["rhino_3d"] });
  expect(gig("onshape and rhino 3d")).toMatchObject({ category: "dev_design", skills: ["onshape", "rhino_3d"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("a rhino").skills).toBeUndefined();
});
