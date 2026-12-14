import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["food festival benefit", "food festival benefit program", "food festival provided benefit", "food festival allowance benefit", "food festival stipend benefit", "food festival coverage benefit", "food festival perk benefit program", "food festival access benefit program", "food festival benefit provided", "employee food festival benefit", "food festival benefit program provided", "food festival benefits", "food festival benefit included", "food festival benefit package", "includes food festival benefit", "free food festival benefit", "food festival benefit-program", "food-festival benefit-program", "food festival benefit plan", "food festival benefit offered", "food festival benefits program", "food festival-benefit", "food-festival benefit", "food-festival-benefit", "food festival-benefit program", "food festival benefits package", "employee food festival benefits", "food festival benefits included", "food-festival benefits", "food festival benefits plan", "food festival benefits offered", "includes food festival benefits", "free food festival benefits", "a food festival benefit", "the food festival benefit", "(food festival benefit)", "food festival benefit?", "food festival benefit:", "food festival benefits program provided", "food\u2013festival benefit", "a food festival benefits", "the food festival benefits", "free food festival benefits program", "includes food festival benefit program", "free food festival benefit program", "food festival benefit available", "food festival benefits available", "employee food festival benefits program", "our food festival benefit", "with food festival benefit", "food festival\u2013benefit", "food festival benefit for employees", "food festival benefits for employees", "food festival benefit for all employees", "food festival benefits for all employees", "food festival benefit for staff", "food festival benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["food festival benefit for all staff", "food festival benefits for all staff", "food\u2014festival benefit", "food festival\u2014benefit", "food\u2014festival benefits", "food festival\u2014benefits", "food\u2013festival benefits", "food festival\u2013benefits", "food festival-benefits", "food-festival-benefits", "food festival-benefits program", "food-festival benefits program", "food-festival benefit program", "food-festival benefit plan", "food-festival benefits plan", "food festival benefit programs", "food festival benefits programs", "food festival benefits-program", "food\u2013festival benefit program", "food\u2014festival benefit program", "a food festival benefit program", "the food festival benefit program", "a food festival benefits program", "food\u2013festival\u2013benefit", "food\u2013festival\u2013benefits", "food\u2014festival\u2014benefit", "food festival benefit for team", "food festival benefits for team", "food festival benefit for the team", "food festival benefits for the team", "including food festival benefit", "including food festival benefits", "includes a food festival benefit", "includes the food festival benefit", "including a food festival benefit", "including the food festival benefit", "your food festival benefit", "food festival benefit packages", "food festival benefit plans", "food festival benefits packages", "food festival benefits plans", "food festival benefit for everyone", "food festival benefits for everyone", "food festival benefit for members", "food festival benefit for workers", "food\u2014festival\u2014benefits", "food festival benefit for team members", "food festival benefits for team members", "food festival benefit for colleagues", "food festival benefits for colleagues", "food festival benefit for teammates", "food festival benefits for teammates", "food festival benefits for workers", "food festival benefit for all workers", "food festival benefit for personnel", "food festival benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("food festival benefit.").must).toEqual(onlySql);
  expect(post("food  festival benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
