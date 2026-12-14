import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fitness stipend benefit", "fitness stipend benefit program", "fitness stipend provided benefit", "fitness stipend allowance benefit", "fitness stipend stipend benefit", "fitness stipend coverage benefit", "fitness stipend perk benefit program", "fitness stipend access benefit program", "fitness stipend benefit provided", "employee fitness stipend benefit", "fitness stipend benefit program provided", "fitness stipend benefits", "fitness stipend benefit included", "fitness stipend benefit package", "includes fitness stipend benefit", "free fitness stipend benefit", "fitness stipend benefit-program", "fitness-stipend benefit-program", "fitness stipend benefit plan", "fitness stipend benefit offered", "fitness stipend benefits program", "fitness stipend-benefit", "fitness-stipend benefit", "fitness-stipend-benefit", "fitness stipend-benefit program", "fitness stipend benefits package", "employee fitness stipend benefits", "fitness stipend benefits included", "fitness-stipend benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fitness stipend benefits plan", "fitness stipend benefits offered", "includes fitness stipend benefits", "free fitness stipend benefits", "a fitness stipend benefit", "the fitness stipend benefit", "(fitness stipend benefit)", "fitness stipend benefit?", "fitness stipend benefit:", "fitness\u2013stipend benefit", "a fitness stipend benefits", "the fitness stipend benefits", "free fitness stipend benefits program", "includes fitness stipend benefit program", "free fitness stipend benefit program", "fitness stipend benefit available", "fitness stipend benefits available", "our fitness stipend benefit", "with fitness stipend benefit", "fitness stipend\u2013benefit", "fitness stipend benefit for employees", "fitness stipend benefits for employees", "fitness stipend benefit for staff", "fitness stipend benefits for staff", "fitness stipend benefit for all staff", "fitness stipend benefits for all staff", "fitness\u2014stipend benefit", "fitness stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fitness stipend benefit.").must).toEqual(onlySql);
  expect(post("fitness  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
