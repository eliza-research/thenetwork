import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cooking lessons benefit", "cooking lessons benefit program", "cooking lessons provided benefit", "cooking lessons allowance benefit", "cooking lessons stipend benefit", "cooking lessons coverage benefit", "cooking lessons perk benefit program", "cooking lessons access benefit program", "cooking lessons benefit provided", "employee cooking lessons benefit", "cooking lessons benefit program provided", "cooking lessons benefits", "cooking lessons benefit included", "cooking lessons benefit package", "includes cooking lessons benefit", "free cooking lessons benefit", "cooking lessons benefit-program", "cooking-lessons benefit-program", "cooking lessons benefit plan", "cooking lessons benefit offered", "cooking lessons benefits program", "cooking lessons-benefit", "cooking-lessons benefit", "cooking-lessons-benefit", "cooking lessons-benefit program", "cooking lessons benefits package", "employee cooking lessons benefits", "cooking lessons benefits included", "cooking-lessons benefits", "cooking lessons benefits plan", "cooking lessons benefits offered", "includes cooking lessons benefits", "free cooking lessons benefits", "a cooking lessons benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the cooking lessons benefit", "(cooking lessons benefit)", "cooking lessons benefit?", "cooking lessons benefit:", "cooking\u2013lessons benefit", "a cooking lessons benefits", "the cooking lessons benefits", "free cooking lessons benefits program", "includes cooking lessons benefit program", "free cooking lessons benefit program", "cooking lessons benefit available", "cooking lessons benefits available", "our cooking lessons benefit", "with cooking lessons benefit", "cooking lessons\u2013benefit", "cooking lessons benefit for employees", "cooking lessons benefits for employees", "cooking lessons benefit for staff", "cooking lessons benefits for staff", "cooking lessons benefit for all staff", "cooking lessons benefits for all staff", "cooking\u2014lessons benefit", "cooking lessons\u2014benefit", "cooking\u2014lessons benefits", "cooking lessons\u2014benefits", "cooking\u2013lessons benefits", "cooking lessons\u2013benefits", "cooking lessons-benefits", "cooking-lessons-benefits", "cooking lessons-benefits program", "cooking-lessons benefits program", "cooking lessons benefit for all employees", "cooking lessons benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cooking lessons benefit.").must).toEqual(onlySql);
  expect(post("cooking  lessons benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
