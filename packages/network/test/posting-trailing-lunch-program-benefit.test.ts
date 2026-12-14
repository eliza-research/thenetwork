import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lunch program benefit", "lunch program benefit program", "lunch program provided benefit", "lunch program allowance benefit", "lunch program stipend benefit", "lunch program coverage benefit", "lunch program perk benefit program", "lunch program access benefit program", "lunch program benefit provided", "employee lunch program benefit", "lunch program benefit program provided", "lunch program benefits", "lunch program benefit included", "lunch program benefit package", "includes lunch program benefit", "free lunch program benefit", "lunch program benefit-program", "lunch-program benefit-program", "lunch program benefit plan", "lunch program benefit offered", "lunch program benefits program", "lunch program-benefit", "lunch-program benefit", "lunch-program-benefit", "lunch program-benefit program", "lunch program benefits package", "employee lunch program benefits", "lunch program benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lunch-program benefits", "lunch program benefits plan", "lunch program benefits offered", "includes lunch program benefits", "free lunch program benefits", "a lunch program benefit", "the lunch program benefit", "(lunch program benefit)", "lunch program benefit?", "lunch program benefit:", "lunch program benefits program provided", "lunch\u2013program benefit", "a lunch program benefits", "the lunch program benefits", "free lunch program benefits program", "includes lunch program benefit program", "free lunch program benefit program", "lunch program benefit available", "lunch program benefits available", "employee lunch program benefits program", "our lunch program benefit", "with lunch program benefit", "lunch program\u2013benefit", "lunch program benefit for employees", "lunch program benefits for employees", "lunch program benefit for all employees", "lunch program benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lunch program benefit.").must).toEqual(onlySql);
  expect(post("lunch  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
