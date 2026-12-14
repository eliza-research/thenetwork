import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a '-free' gig skill is not saved as a wanted skill", () => {
  expect(parseGigPosting("need a developer in Brooklyn, react-free stack, python, $50/hr").skills).toEqual(["python"]);
  expect(parseGigPosting("need a developer in Brooklyn, python-free, react, $50/hr").skills).toEqual(["react"]);
  expect(parseGigPosting("need a developer in Brooklyn, free of react, python, $50/hr").skills).toEqual(["python"]);
});

test("a stated gig skill is unchanged", () => {
  expect(parseGigPosting("need a developer in Brooklyn, react and python, $50/hr").skills).toEqual(["react", "python"]);
  expect(parseGigPosting("need a developer in Brooklyn, no react, python, $50/hr").skills).toEqual(["python"]);
});
