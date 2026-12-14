import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tea selection benefit", "tea selection benefit program", "tea selection provided benefit", "tea selection allowance benefit", "tea selection stipend benefit", "tea selection coverage benefit", "tea selection perk benefit program", "tea selection access benefit program", "tea selection benefit provided", "employee tea selection benefit", "tea selection benefit program provided", "tea selection benefits", "tea selection benefit included", "tea selection benefit package", "includes tea selection benefit", "free tea selection benefit", "tea selection benefit-program", "tea-selection benefit-program", "tea selection benefit plan", "tea selection benefit offered", "tea selection benefits program", "tea selection-benefit", "tea-selection benefit", "tea-selection-benefit", "tea selection-benefit program", "tea selection benefits package", "employee tea selection benefits", "tea selection benefits included", "tea-selection benefits", "tea selection benefits plan", "tea selection benefits offered", "includes tea selection benefits", "free tea selection benefits", "a tea selection benefit", "the tea selection benefit", "tea-selection benefit program", "tea-selection benefit plan", "tea-selection benefits plan", "tea selection benefit programs", "tea selection benefits programs", "tea selection benefits-program", "tea\u2013selection benefit program", "tea\u2014selection benefit program", "a tea selection benefit program", "the tea selection benefit program", "a tea selection benefits program", "tea\u2013selection\u2013benefit", "tea\u2013selection\u2013benefits", "tea\u2014selection\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(tea selection benefit)", "tea selection benefit?", "tea selection benefit:", "tea selection benefits program provided", "tea\u2013selection benefit", "a tea selection benefits", "the tea selection benefits", "free tea selection benefits program", "includes tea selection benefit program", "free tea selection benefit program", "tea selection benefit available", "tea selection benefits available", "employee tea selection benefits program", "our tea selection benefit", "with tea selection benefit", "tea selection\u2013benefit", "tea selection benefit for employees", "tea selection benefits for employees", "tea selection benefit for all employees", "tea selection benefits for all employees", "tea selection benefit for staff", "tea selection benefits for staff", "tea selection benefit for all staff", "tea selection benefits for all staff", "tea\u2014selection benefit", "tea selection\u2014benefit", "tea\u2014selection benefits", "tea selection\u2014benefits", "tea\u2013selection benefits", "tea selection\u2013benefits", "tea selection-benefits", "tea-selection-benefits", "tea selection-benefits program", "tea-selection benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tea selection benefit.").must).toEqual(onlySql);
  expect(post("tea  selection benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
