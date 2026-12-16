import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("substance painter and autodesk inventor read as gig skills like figma", () => {
  expect(gig("substance painter")).toMatchObject({ category: "dev_design", skills: ["substance_painter"] });
  expect(gig("substance 3d painter")).toMatchObject({ category: "dev_design", skills: ["substance_painter"] });
  expect(gig("autodesk inventor")).toMatchObject({ category: "dev_design", skills: ["inventor"] });
  expect(gig("substance painter and autodesk inventor")).toMatchObject({ category: "dev_design", skills: ["substance_painter", "inventor"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("substance").skills).toBeUndefined();
  expect(gig("inventor").skills).toBeUndefined();
  expect(gig("painter").category).toBe("labor_moving");
  expect(gig("painter").skills).toBeUndefined();
});
