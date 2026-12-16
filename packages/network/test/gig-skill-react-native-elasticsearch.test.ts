import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("react native and elasticsearch read as gig skills like react", () => {
  expect(gig("react native")).toMatchObject({ category: "dev_design", skills: ["react", "react_native"] });
  expect(gig("elasticsearch")).toMatchObject({ category: "dev_design", skills: ["elasticsearch"] });
  expect(gig("elasticsearch clusters")).toMatchObject({ category: "dev_design", skills: ["elasticsearch"] });
  expect(gig("react native and elasticsearch")).toMatchObject({ category: "dev_design", skills: ["react", "react_native", "elasticsearch"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("a native speaker").skills).toBeUndefined();
});
