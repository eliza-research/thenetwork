import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("bubble app and sketch app read as gig skills like figma, without the word designer", () => {
  expect(gig("bubble app")).toMatchObject({ category: "dev_design", skills: ["bubble"] });
  expect(gig("bubble no-code")).toMatchObject({ category: "dev_design", skills: ["bubble"] });
  expect(gig("bubble.io")).toMatchObject({ category: "dev_design", skills: ["bubble"] });
  expect(gig("bubble.io app")).toMatchObject({ category: "dev_design", skills: ["bubble"] });
  expect(gig("bubble.io developer")).toMatchObject({ category: "dev_design", skills: ["bubble"] });
  expect(gig("sketch app")).toMatchObject({ category: "dev_design", skills: ["sketch"] });
  expect(gig("sketch ui")).toMatchObject({ category: "dev_design", skills: ["sketch"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("bubble tea shop staff").skills).toBeUndefined();
  expect(gig("a rough sketch of the plan").skills).toBeUndefined();
});
