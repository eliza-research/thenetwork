import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("objective-c and swiftui read as gig skills like react", () => {
  expect(gig("objective-c")).toMatchObject({ category: "dev_design", skills: ["objective_c"] });
  expect(gig("objective c developers")).toMatchObject({ category: "dev_design", skills: ["objective_c"] });
  expect(gig("swiftui")).toMatchObject({ category: "dev_design", skills: ["swiftui"] });
  expect(gig("objective-c and swiftui")).toMatchObject({ category: "dev_design", skills: ["objective_c", "swiftui"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("an objective view").skills).toBeUndefined();
});
