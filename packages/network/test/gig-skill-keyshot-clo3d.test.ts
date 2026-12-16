import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("keyshot and clo3d read as gig skills like figma", () => {
  expect(gig("keyshot")).toMatchObject({ category: "dev_design", skills: ["keyshot"] });
  expect(gig("keyshot renders")).toMatchObject({ category: "dev_design", skills: ["keyshot"] });
  expect(gig("clo3d")).toMatchObject({ category: "dev_design", skills: ["clo3d"] });
  expect(gig("keyshot renders and clo3d garments")).toMatchObject({ category: "dev_design", skills: ["keyshot", "clo3d"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
});
