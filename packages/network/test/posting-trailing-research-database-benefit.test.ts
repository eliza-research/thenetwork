import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["research database benefit", "research database benefit program", "research database provided benefit", "research database allowance benefit", "research database stipend benefit", "research database coverage benefit", "research database perk benefit program", "research database access benefit program", "research database benefit provided", "employee research database benefit", "research database benefits", "research database benefit included", "research database benefit package", "includes research database benefit", "free research database benefit", "research database benefit-program", "research-database benefit-program", "research database benefit plan", "research database benefit offered", "research database benefits program", "research database-benefit", "research-database benefit", "research-database-benefit", "research database-benefit program", "research database benefits package", "employee research database benefits", "research database benefits included", "research-database benefits", "research database benefits plan", "research database benefits offered", "includes research database benefits", "free research database benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a research database benefit", "the research database benefit", "(research database benefit)", "research database benefit?", "research database benefit:", "research\u2013database benefit", "a research database benefits", "the research database benefits", "free research database benefits program", "free research database benefit program", "research database benefit available", "research database benefits available", "our research database benefit", "with research database benefit", "research database\u2013benefit", "research database benefit for employees", "research database benefits for employees", "research database benefit for staff", "research database benefits for staff", "research database benefit for all staff", "research database benefits for all staff", "research\u2014database benefit", "research database\u2014benefit", "research\u2014database benefits", "research database\u2014benefits", "research\u2013database benefits", "research database\u2013benefits", "research database-benefits", "research-database-benefits", "research database-benefits program", "research-database benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("research database benefit.").must).toEqual(onlySql);
  expect(post("research  database benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
