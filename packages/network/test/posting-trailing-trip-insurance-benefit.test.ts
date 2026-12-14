import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["trip insurance benefit", "trip insurance benefit program", "trip insurance provided benefit", "trip insurance allowance benefit", "trip insurance stipend benefit", "trip insurance coverage benefit", "trip insurance perk benefit program", "trip insurance access benefit program", "trip insurance benefit provided", "employee trip insurance benefit", "trip insurance benefit program provided", "trip insurance benefits", "trip insurance benefit included", "trip insurance benefit package", "includes trip insurance benefit", "free trip insurance benefit", "trip insurance benefit-program", "trip-insurance benefit-program", "trip insurance benefit plan", "trip insurance benefit offered", "trip insurance benefits program", "trip insurance-benefit", "trip-insurance benefit", "trip-insurance-benefit", "trip insurance-benefit program", "trip insurance benefits package", "employee trip insurance benefits", "trip insurance benefits included", "trip-insurance benefits", "trip insurance benefits plan", "trip insurance benefits offered", "includes trip insurance benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free trip insurance benefits", "a trip insurance benefit", "the trip insurance benefit", "(trip insurance benefit)", "trip insurance benefit?", "trip insurance benefit:", "trip insurance benefits program provided", "trip\u2013insurance benefit", "a trip insurance benefits", "the trip insurance benefits", "free trip insurance benefits program", "includes trip insurance benefit program", "free trip insurance benefit program", "trip insurance benefit available", "trip insurance benefits available", "employee trip insurance benefits program", "our trip insurance benefit", "with trip insurance benefit", "trip insurance\u2013benefit", "trip insurance benefit for employees", "trip insurance benefits for employees", "trip insurance benefit for all employees", "trip insurance benefit for staff", "trip insurance benefits for staff", "trip insurance benefit for all staff", "trip insurance benefits for all staff", "trip\u2014insurance benefit", "trip insurance\u2014benefit", "trip\u2014insurance benefits", "trip insurance\u2014benefits", "trip\u2013insurance benefits", "trip insurance\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("trip insurance benefit.").must).toEqual(onlySql);
  expect(post("trip  insurance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
