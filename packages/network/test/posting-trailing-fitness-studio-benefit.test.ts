import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fitness studio benefit", "fitness studio benefit program", "fitness studio provided benefit", "fitness studio allowance benefit", "fitness studio stipend benefit", "fitness studio coverage benefit", "fitness studio perk benefit program", "fitness studio access benefit program", "fitness studio benefit provided", "employee fitness studio benefit", "fitness studio benefit program provided", "fitness studio benefits", "fitness studio benefit included", "fitness studio benefit package", "includes fitness studio benefit", "free fitness studio benefit", "fitness studio benefit-program", "fitness-studio benefit-program", "fitness studio benefit plan", "fitness studio benefit offered", "fitness studio benefits program", "fitness studio-benefit", "fitness-studio benefit", "fitness-studio-benefit", "fitness studio-benefit program", "fitness studio benefits package", "employee fitness studio benefits", "fitness studio benefits included", "fitness-studio benefits", "fitness studio benefits plan", "fitness studio benefits offered", "includes fitness studio benefits", "free fitness studio benefits", "a fitness studio benefit", "the fitness studio benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(fitness studio benefit)", "fitness studio benefit?", "fitness studio benefit:", "fitness studio benefits program provided", "fitness\u2013studio benefit", "a fitness studio benefits", "the fitness studio benefits", "free fitness studio benefits program", "includes fitness studio benefit program", "free fitness studio benefit program", "fitness studio benefit available", "fitness studio benefits available", "employee fitness studio benefits program", "our fitness studio benefit", "with fitness studio benefit", "fitness studio\u2013benefit", "fitness studio benefit for employees", "fitness studio benefits for employees", "fitness studio benefit for all employees", "fitness studio benefit for staff", "fitness studio benefits for staff", "fitness studio benefit for all staff", "fitness studio benefits for all staff", "fitness\u2014studio benefit", "fitness studio\u2014benefit", "fitness\u2014studio benefits", "fitness studio\u2014benefits", "fitness\u2013studio benefits", "fitness studio\u2013benefits", "fitness studio-benefits", "fitness-studio-benefits", "fitness studio-benefits program", "fitness-studio benefits program", "fitness studio benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fitness studio benefit.").must).toEqual(onlySql);
  expect(post("fitness  studio benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
