import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("gulp builds and grunt builds read as gig skills like react", () => {
  expect(gig("gulp build")).toMatchObject({ category: "dev_design", skills: ["gulp_build"] });
  expect(gig("gulp builds")).toMatchObject({ category: "dev_design", skills: ["gulp_build"] });
  expect(gig("grunt build")).toMatchObject({ category: "dev_design", skills: ["grunt_build"] });
  expect(gig("gulp tasks and grunt builds")).toMatchObject({ category: "dev_design", skills: ["gulp_build", "grunt_build"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("gulp").skills).toBeUndefined();
  expect(gig("grunt").skills).toBeUndefined();
});
