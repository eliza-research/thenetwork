import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meditation pod benefit", "meditation pod benefit program", "meditation pod provided benefit", "meditation pod allowance benefit", "meditation pod stipend benefit", "meditation pod coverage benefit", "meditation pod perk benefit program", "meditation pod access benefit program", "meditation pod benefit provided", "employee meditation pod benefit", "meditation pod benefit program provided", "meditation pod benefits", "meditation pod benefit included", "meditation pod benefit package", "includes meditation pod benefit", "free meditation pod benefit", "meditation pod benefit-program", "meditation-pod benefit-program", "meditation pod benefit plan", "meditation pod benefit offered", "meditation pod benefits program", "meditation pod-benefit", "meditation-pod benefit", "meditation-pod-benefit", "meditation pod-benefit program", "meditation pod benefits package", "employee meditation pod benefits", "meditation pod benefits included", "meditation-pod benefits", "meditation pod benefits plan", "meditation pod benefits offered", "includes meditation pod benefits", "free meditation pod benefits", "a meditation pod benefit", "the meditation pod benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(meditation pod benefit)", "meditation pod benefit?", "meditation pod benefit:", "meditation pod benefits program provided", "meditation\u2013pod benefit", "a meditation pod benefits", "the meditation pod benefits", "free meditation pod benefits program", "includes meditation pod benefit program", "free meditation pod benefit program", "meditation pod benefit available", "meditation pod benefits available", "employee meditation pod benefits program", "our meditation pod benefit", "with meditation pod benefit", "meditation pod\u2013benefit", "meditation pod benefit for employees", "meditation pod benefits for employees", "meditation pod benefit for all employees", "meditation pod benefit for staff", "meditation pod benefits for staff", "meditation pod benefit for all staff", "meditation pod benefits for all staff", "meditation\u2014pod benefit", "meditation pod\u2014benefit", "meditation\u2014pod benefits", "meditation pod\u2014benefits", "meditation\u2013pod benefits", "meditation pod\u2013benefits", "meditation pod-benefits", "meditation-pod-benefits", "meditation pod-benefits program", "meditation-pod benefits program", "meditation pod benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meditation pod benefit.").must).toEqual(onlySql);
  expect(post("meditation  pod benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
