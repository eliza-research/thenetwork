import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fitness program benefit", "fitness program benefit program", "fitness program provided benefit", "fitness program allowance benefit", "fitness program stipend benefit", "fitness program coverage benefit", "fitness program perk benefit program", "fitness program access benefit program", "fitness program benefit provided", "employee fitness program benefit", "fitness program benefit program provided", "fitness program benefits", "fitness program benefit included", "fitness program benefit package", "includes fitness program benefit", "free fitness program benefit", "fitness program benefit-program", "fitness-program benefit-program", "fitness program benefit plan", "fitness program benefit offered", "fitness program benefits program", "fitness program-benefit", "fitness-program benefit", "fitness-program-benefit", "fitness program-benefit program", "fitness program benefits package", "employee fitness program benefits", "fitness program benefits included", "fitness-program benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fitness program benefits plan", "fitness program benefits offered", "includes fitness program benefits", "free fitness program benefits", "a fitness program benefit", "the fitness program benefit", "(fitness program benefit)", "fitness program benefit?", "fitness program benefit:", "fitness\u2013program benefit", "a fitness program benefits", "the fitness program benefits", "free fitness program benefits program", "includes fitness program benefit program", "free fitness program benefit program", "fitness program benefit available", "fitness program benefits available", "our fitness program benefit", "with fitness program benefit", "fitness program\u2013benefit", "fitness program benefit for employees", "fitness program benefits for employees", "fitness program benefit for staff", "fitness program benefits for staff", "fitness program benefit for all staff", "fitness program benefits for all staff", "fitness\u2014program benefit", "fitness program\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fitness program benefit.").must).toEqual(onlySql);
  expect(post("fitness  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
