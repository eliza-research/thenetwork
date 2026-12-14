import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sparkling water benefit", "sparkling water benefit program", "sparkling water provided benefit", "sparkling water allowance benefit", "sparkling water stipend benefit", "sparkling water coverage benefit", "sparkling water perk benefit program", "sparkling water access benefit program", "sparkling water benefit provided", "employee sparkling water benefit", "sparkling water benefit program provided", "sparkling water benefits", "sparkling water benefit included", "sparkling water benefit package", "includes sparkling water benefit", "free sparkling water benefit", "sparkling water benefit-program", "sparkling-water benefit-program", "sparkling water benefit plan", "sparkling water benefit offered", "sparkling water benefits program", "sparkling water-benefit", "sparkling-water benefit", "sparkling-water-benefit", "sparkling water-benefit program", "sparkling water benefits package", "employee sparkling water benefits", "sparkling water benefits included", "sparkling-water benefits", "sparkling water benefits plan", "sparkling water benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes sparkling water benefits", "free sparkling water benefits", "a sparkling water benefit", "the sparkling water benefit", "(sparkling water benefit)", "sparkling water benefit?", "sparkling water benefit:", "sparkling\u2013water benefit", "a sparkling water benefits", "the sparkling water benefits", "free sparkling water benefits program", "includes sparkling water benefit program", "free sparkling water benefit program", "sparkling water benefit available", "sparkling water benefits available", "our sparkling water benefit", "with sparkling water benefit", "sparkling water\u2013benefit", "sparkling water benefit for employees", "sparkling water benefits for employees", "sparkling water benefit for staff", "sparkling water benefits for staff", "sparkling water benefit for all staff", "sparkling water benefits for all staff", "sparkling\u2014water benefit", "sparkling water\u2014benefit", "sparkling\u2014water benefits", "sparkling water\u2014benefits", "sparkling\u2013water benefits", "sparkling water\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("sparkling water benefit.").must).toEqual(onlySql);
  expect(post("sparkling  water benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
