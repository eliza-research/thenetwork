import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("coreldraw and paint tool sai read as creative gig skills like graphic design", () => {
  expect(gig("coreldraw")).toMatchObject({ category: "creative", skills: ["coreldraw"] });
  expect(gig("corel draw logos")).toMatchObject({ category: "creative", skills: ["coreldraw"] });
  expect(gig("paint tool sai")).toMatchObject({ category: "creative", skills: ["paint_tool_sai"] });
  expect(gig("coreldraw and paint tool sai brushes")).toMatchObject({ category: "creative", skills: ["coreldraw", "paint_tool_sai"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("graphic design")).toMatchObject({ category: "creative", skills: ["design"] });
  expect(gig("paint").skills).toBeUndefined();
});
