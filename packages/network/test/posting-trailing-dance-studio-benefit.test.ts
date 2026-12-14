import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dance studio benefit", "dance studio benefit program", "dance studio provided benefit", "dance studio allowance benefit", "dance studio stipend benefit", "dance studio coverage benefit", "dance studio perk benefit program", "dance studio access benefit program", "dance studio benefit provided", "employee dance studio benefit", "dance studio benefit program provided", "dance studio benefits", "dance studio benefit included", "dance studio benefit package", "includes dance studio benefit", "free dance studio benefit", "dance studio benefit-program", "dance-studio benefit-program", "dance studio benefit plan", "dance studio benefit offered", "dance studio benefits program", "dance studio-benefit", "dance-studio benefit", "dance-studio-benefit", "dance studio-benefit program", "dance studio benefits package", "employee dance studio benefits", "dance studio benefits included", "dance-studio benefits", "dance studio benefits plan", "dance studio benefits offered", "includes dance studio benefits", "free dance studio benefits", "a dance studio benefit", "the dance studio benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(dance studio benefit)", "dance studio benefit?", "dance studio benefit:", "dance studio benefits program provided", "dance\u2013studio benefit", "a dance studio benefits", "the dance studio benefits", "free dance studio benefits program", "includes dance studio benefit program", "free dance studio benefit program", "dance studio benefit available", "dance studio benefits available", "employee dance studio benefits program", "our dance studio benefit", "with dance studio benefit", "dance studio\u2013benefit", "dance studio benefit for employees", "dance studio benefits for employees", "dance studio benefit for all employees", "dance studio benefits for all employees", "dance studio benefit for staff", "dance studio benefits for staff", "dance studio benefit for all staff", "dance studio benefits for all staff", "dance\u2014studio benefit", "dance studio\u2014benefit", "dance\u2014studio benefits", "dance studio\u2014benefits", "dance\u2013studio benefits", "dance studio\u2013benefits", "dance studio-benefits", "dance-studio-benefits", "dance studio-benefits program", "dance-studio benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dance studio benefit.").must).toEqual(onlySql);
  expect(post("dance  studio benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
