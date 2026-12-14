import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cold plunge benefit", "cold plunge benefit program", "cold plunge provided benefit", "cold plunge allowance benefit", "cold plunge stipend benefit", "cold plunge coverage benefit", "cold plunge perk benefit program", "cold plunge access benefit program", "cold plunge benefit provided", "employee cold plunge benefit", "cold plunge benefit program provided", "cold plunge benefits", "cold plunge benefit included", "cold plunge benefit package", "includes cold plunge benefit", "free cold plunge benefit", "cold plunge benefit-program", "cold-plunge benefit-program", "cold plunge benefit plan", "cold plunge benefit offered", "cold plunge benefits program", "cold plunge-benefit", "cold-plunge benefit", "cold-plunge-benefit", "cold plunge-benefit program", "cold plunge benefits package", "employee cold plunge benefits", "cold plunge benefits included", "cold-plunge benefits", "cold plunge benefits plan", "cold plunge benefits offered", "includes cold plunge benefits", "free cold plunge benefits", "a cold plunge benefit", "the cold plunge benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(cold plunge benefit)", "cold plunge benefit?", "cold plunge benefit:", "cold plunge benefits program provided", "cold\u2013plunge benefit", "a cold plunge benefits", "the cold plunge benefits", "free cold plunge benefits program", "includes cold plunge benefit program", "free cold plunge benefit program", "cold plunge benefit available", "cold plunge benefits available", "employee cold plunge benefits program", "our cold plunge benefit", "with cold plunge benefit", "cold plunge\u2013benefit", "cold plunge benefit for employees", "cold plunge benefits for employees", "cold plunge benefit for all employees", "cold plunge benefits for all employees", "cold plunge benefit for staff", "cold plunge benefits for staff", "cold plunge benefit for all staff", "cold plunge benefits for all staff", "cold\u2014plunge benefit", "cold plunge\u2014benefit", "cold\u2014plunge benefits", "cold plunge\u2014benefits", "cold\u2013plunge benefits", "cold plunge\u2013benefits", "cold plunge-benefits", "cold-plunge-benefits", "cold plunge-benefits program", "cold-plunge benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cold plunge benefit.").must).toEqual(onlySql);
  expect(post("cold  plunge benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
