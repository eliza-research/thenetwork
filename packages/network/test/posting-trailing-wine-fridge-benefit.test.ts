import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wine fridge benefit", "wine fridge benefit program", "wine fridge provided benefit", "wine fridge allowance benefit", "wine fridge stipend benefit", "wine fridge coverage benefit", "wine fridge perk benefit program", "wine fridge access benefit program", "wine fridge benefit provided", "employee wine fridge benefit", "wine fridge benefit program provided", "wine fridge benefits", "wine fridge benefit included", "wine fridge benefit package", "includes wine fridge benefit", "free wine fridge benefit", "wine fridge benefit-program", "wine-fridge benefit-program", "wine fridge benefit plan", "wine fridge benefit offered", "wine fridge benefits program", "wine fridge-benefit", "wine-fridge benefit", "wine-fridge-benefit", "wine fridge-benefit program", "wine fridge benefits package", "employee wine fridge benefits", "wine fridge benefits included", "wine-fridge benefits", "wine fridge benefits plan", "wine fridge benefits offered", "includes wine fridge benefits", "free wine fridge benefits", "a wine fridge benefit", "the wine fridge benefit", "wine-fridge benefit program", "wine-fridge benefit plan", "wine-fridge benefits plan", "wine fridge benefit programs", "wine fridge benefits programs", "wine fridge benefits-program", "wine\u2013fridge benefit program", "wine\u2014fridge benefit program", "a wine fridge benefit program", "the wine fridge benefit program", "a wine fridge benefits program", "wine\u2013fridge\u2013benefit", "wine\u2013fridge\u2013benefits", "wine\u2014fridge\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(wine fridge benefit)", "wine fridge benefit?", "wine fridge benefit:", "wine fridge benefits program provided", "wine\u2013fridge benefit", "a wine fridge benefits", "the wine fridge benefits", "free wine fridge benefits program", "includes wine fridge benefit program", "free wine fridge benefit program", "wine fridge benefit available", "wine fridge benefits available", "employee wine fridge benefits program", "our wine fridge benefit", "with wine fridge benefit", "wine fridge\u2013benefit", "wine fridge benefit for employees", "wine fridge benefits for employees", "wine fridge benefit for all employees", "wine fridge benefits for all employees", "wine fridge benefit for staff", "wine fridge benefits for staff", "wine fridge benefit for all staff", "wine fridge benefits for all staff", "wine\u2014fridge benefit", "wine fridge\u2014benefit", "wine\u2014fridge benefits", "wine fridge\u2014benefits", "wine\u2013fridge benefits", "wine fridge\u2013benefits", "wine fridge-benefits", "wine-fridge-benefits", "wine fridge-benefits program", "wine-fridge benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wine fridge benefit.").must).toEqual(onlySql);
  expect(post("wine  fridge benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
