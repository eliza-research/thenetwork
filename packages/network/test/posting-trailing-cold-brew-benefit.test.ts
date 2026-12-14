import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cold brew benefit", "cold brew benefit program", "cold brew provided benefit", "cold brew allowance benefit", "cold brew stipend benefit", "cold brew coverage benefit", "cold brew perk benefit program", "cold brew access benefit program", "cold brew benefit provided", "employee cold brew benefit", "cold brew benefit program provided", "cold brew benefits", "cold brew benefit included", "cold brew benefit package", "includes cold brew benefit", "free cold brew benefit", "cold brew benefit-program", "cold-brew benefit-program", "cold brew benefit plan", "cold brew benefit offered", "cold brew benefits program", "cold brew-benefit", "cold-brew benefit", "cold-brew-benefit", "cold brew-benefit program", "cold brew benefits package", "employee cold brew benefits", "cold brew benefits included", "cold-brew benefits", "cold brew benefits plan", "cold brew benefits offered", "includes cold brew benefits", "free cold brew benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a cold brew benefit", "the cold brew benefit", "(cold brew benefit)", "cold brew benefit?", "cold brew benefit:", "cold brew benefits program provided", "cold\u2013brew benefit", "a cold brew benefits", "the cold brew benefits", "free cold brew benefits program", "includes cold brew benefit program", "free cold brew benefit program", "cold brew benefit available", "cold brew benefits available", "employee cold brew benefits program", "our cold brew benefit", "with cold brew benefit", "cold brew\u2013benefit", "cold brew benefit for employees", "cold brew benefits for employees", "cold brew benefit for all employees", "cold brew benefits for all employees", "cold brew benefit for staff", "cold brew benefits for staff", "cold brew benefit for all staff", "cold brew benefits for all staff", "cold\u2014brew benefit", "cold brew\u2014benefit", "cold\u2014brew benefits", "cold brew\u2014benefits", "cold\u2013brew benefits", "cold brew\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cold brew benefit.").must).toEqual(onlySql);
  expect(post("cold  brew benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
