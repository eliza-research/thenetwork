import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("selenium webdriver and cypress testing read as gig skills like react", () => {
  expect(gig("selenium webdriver")).toMatchObject({ category: "dev_design", skills: ["selenium"] });
  expect(gig("selenium automation")).toMatchObject({ category: "dev_design", skills: ["selenium"] });
  expect(gig("cypress testing")).toMatchObject({ category: "dev_design", skills: ["cypress"] });
  expect(gig("selenium testing and cypress e2e")).toMatchObject({ category: "dev_design", skills: ["selenium", "cypress"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("a cypress tree in the yard").skills).toBeUndefined();
  expect(gig("selenium supplement advice").skills).toBeUndefined();
});
