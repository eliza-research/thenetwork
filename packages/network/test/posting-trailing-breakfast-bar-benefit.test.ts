import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["breakfast bar benefit", "breakfast bar benefit program", "breakfast bar provided benefit", "breakfast bar allowance benefit", "breakfast bar stipend benefit", "breakfast bar coverage benefit", "breakfast bar perk benefit program", "breakfast bar access benefit program", "breakfast bar benefit provided", "employee breakfast bar benefit", "breakfast bar benefit program provided", "breakfast bar benefits", "breakfast bar benefit included", "breakfast bar benefit package", "includes breakfast bar benefit", "free breakfast bar benefit", "breakfast bar benefit-program", "breakfast-bar benefit-program", "breakfast bar benefit plan", "breakfast bar benefit offered", "breakfast bar benefits program", "breakfast bar-benefit", "breakfast-bar benefit", "breakfast-bar-benefit", "breakfast bar-benefit program", "breakfast bar benefits package", "employee breakfast bar benefits", "breakfast bar benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["breakfast-bar benefits", "breakfast bar benefits plan", "breakfast bar benefits offered", "includes breakfast bar benefits", "free breakfast bar benefits", "a breakfast bar benefit", "the breakfast bar benefit", "(breakfast bar benefit)", "breakfast bar benefit?", "breakfast bar benefit:", "breakfast bar benefits program provided", "breakfast\u2013bar benefit", "a breakfast bar benefits", "the breakfast bar benefits", "free breakfast bar benefits program", "includes breakfast bar benefit program", "free breakfast bar benefit program", "breakfast bar benefit available", "breakfast bar benefits available", "employee breakfast bar benefits program", "our breakfast bar benefit", "with breakfast bar benefit", "breakfast bar\u2013benefit", "breakfast bar benefit for employees", "breakfast bar benefits for employees", "breakfast bar benefit for all employees", "breakfast bar benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("breakfast bar benefit.").must).toEqual(onlySql);
  expect(post("breakfast  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
