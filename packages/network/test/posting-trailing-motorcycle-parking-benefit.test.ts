import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["motorcycle parking benefit", "motorcycle parking benefit program", "motorcycle parking provided benefit", "motorcycle parking allowance benefit", "motorcycle parking stipend benefit", "motorcycle parking coverage benefit", "motorcycle parking perk benefit program", "motorcycle parking benefit provided", "employee motorcycle parking benefit", "motorcycle parking benefits", "motorcycle parking benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["motorcycle-parking benefit", "motorcycle-parking benefit program", "motorcycle parking benefit package", "includes motorcycle parking benefit", "free motorcycle parking benefit", "motorcycle parking benefit-program", "motorcycle-parking benefit-program", "motorcycle parking-benefit", "motorcycle-parking-benefit", "motorcycle parking-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("motorcycle parking benefit.").must).toEqual(onlySql);
  expect(post("motorcycle  parking benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
