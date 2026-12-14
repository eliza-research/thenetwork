import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["soda fountain benefit", "soda fountain benefit program", "soda fountain provided benefit", "soda fountain allowance benefit", "soda fountain stipend benefit", "soda fountain coverage benefit", "soda fountain perk benefit program", "soda fountain access benefit program", "soda fountain benefit provided", "employee soda fountain benefit", "soda fountain benefit program provided", "soda fountain benefits", "soda fountain benefit included", "soda fountain benefit package", "includes soda fountain benefit", "free soda fountain benefit", "soda fountain benefit-program", "soda-fountain benefit-program", "soda fountain benefit plan", "soda fountain benefit offered", "soda fountain benefits program", "soda fountain-benefit", "soda-fountain benefit", "soda-fountain-benefit", "soda fountain-benefit program", "soda fountain benefits package", "employee soda fountain benefits", "soda fountain benefits included", "soda-fountain benefits", "soda fountain benefits plan", "soda fountain benefits offered", "includes soda fountain benefits", "free soda fountain benefits", "a soda fountain benefit", "soda-fountain benefit program", "soda-fountain benefit plan", "soda-fountain benefits plan", "soda fountain benefit programs", "soda fountain benefits programs", "soda fountain benefits-program", "soda\u2013fountain benefit program", "soda\u2014fountain benefit program", "a soda fountain benefit program", "the soda fountain benefit program", "a soda fountain benefits program", "soda\u2013fountain\u2013benefit", "soda\u2013fountain\u2013benefits", "soda\u2014fountain\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the soda fountain benefit", "(soda fountain benefit)", "soda fountain benefit?", "soda fountain benefit:", "soda fountain benefits program provided", "soda\u2013fountain benefit", "a soda fountain benefits", "the soda fountain benefits", "free soda fountain benefits program", "includes soda fountain benefit program", "free soda fountain benefit program", "soda fountain benefit available", "soda fountain benefits available", "employee soda fountain benefits program", "our soda fountain benefit", "with soda fountain benefit", "soda fountain\u2013benefit", "soda fountain benefit for employees", "soda fountain benefits for employees", "soda fountain benefit for all employees", "soda fountain benefits for all employees", "soda fountain benefit for staff", "soda fountain benefits for staff", "soda fountain benefit for all staff", "soda fountain benefits for all staff", "soda\u2014fountain benefit", "soda fountain\u2014benefit", "soda\u2014fountain benefits", "soda fountain\u2014benefits", "soda\u2013fountain benefits", "soda fountain\u2013benefits", "soda fountain-benefits", "soda-fountain-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("soda fountain benefit.").must).toEqual(onlySql);
  expect(post("soda  fountain benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
