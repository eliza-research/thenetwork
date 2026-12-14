import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["beer tap benefit", "beer tap benefit program", "beer tap provided benefit", "beer tap allowance benefit", "beer tap stipend benefit", "beer tap coverage benefit", "beer tap perk benefit program", "beer tap access benefit program", "beer tap benefit provided", "employee beer tap benefit", "beer tap benefit program provided", "beer tap benefits", "beer tap benefit included", "beer tap benefit package", "includes beer tap benefit", "free beer tap benefit", "beer tap benefit-program", "beer-tap benefit-program", "beer tap benefit plan", "beer tap benefit offered", "beer tap benefits program", "beer tap-benefit", "beer-tap benefit", "beer-tap-benefit", "beer tap-benefit program", "beer tap benefits package", "employee beer tap benefits", "beer tap benefits included", "beer-tap benefits", "beer tap benefits plan", "beer tap benefits offered", "includes beer tap benefits", "free beer tap benefits", "a beer tap benefit", "the beer tap benefit", "beer-tap benefit program", "beer-tap benefit plan", "beer-tap benefits plan", "beer tap benefit programs", "beer tap benefits programs", "beer tap benefits-program", "beer\u2013tap benefit program", "beer\u2014tap benefit program", "a beer tap benefit program", "the beer tap benefit program", "a beer tap benefits program", "beer\u2013tap\u2013benefit", "beer\u2013tap\u2013benefits", "beer\u2014tap\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(beer tap benefit)", "beer tap benefit?", "beer tap benefit:", "beer tap benefits program provided", "beer\u2013tap benefit", "a beer tap benefits", "the beer tap benefits", "free beer tap benefits program", "includes beer tap benefit program", "free beer tap benefit program", "beer tap benefit available", "beer tap benefits available", "employee beer tap benefits program", "our beer tap benefit", "with beer tap benefit", "beer tap\u2013benefit", "beer tap benefit for employees", "beer tap benefits for employees", "beer tap benefit for all employees", "beer tap benefits for all employees", "beer tap benefit for staff", "beer tap benefits for staff", "beer tap benefit for all staff", "beer tap benefits for all staff", "beer\u2014tap benefit", "beer tap\u2014benefit", "beer\u2014tap benefits", "beer tap\u2014benefits", "beer\u2013tap benefits", "beer tap\u2013benefits", "beer tap-benefits", "beer-tap-benefits", "beer tap-benefits program", "beer-tap benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("beer tap benefit.").must).toEqual(onlySql);
  expect(post("beer  tap benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
