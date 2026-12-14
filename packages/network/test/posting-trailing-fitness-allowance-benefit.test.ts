import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fitness allowance benefit", "fitness allowance benefit program", "fitness allowance provided benefit", "fitness allowance allowance benefit", "fitness allowance stipend benefit", "fitness allowance coverage benefit", "fitness allowance perk benefit program", "fitness allowance access benefit program", "fitness allowance benefit provided", "employee fitness allowance benefit", "fitness allowance benefits", "fitness allowance benefit included", "fitness-allowance benefit", "fitness-allowance benefit program", "fitness allowance benefit package", "includes fitness allowance benefit", "free fitness allowance benefit", "fitness allowance benefit-program", "fitness-allowance benefit-program", "fitness allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fitness-allowance-benefit", "fitness allowance-benefit program", "fitness allowance benefit plan", "fitness allowance benefit offered", "fitness allowance benefits program", "fitness allowance benefits package", "employee fitness allowance benefits", "fitness allowance benefits included", "fitness-allowance benefits", "fitness allowance benefits plan", "fitness allowance benefits offered", "includes fitness allowance benefits", "free fitness allowance benefits", "a fitness allowance benefit", "the fitness allowance benefit", "(fitness allowance benefit)", "fitness allowance benefit?", "fitness allowance benefit:", "fitness\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fitness allowance benefit.").must).toEqual(onlySql);
  expect(post("fitness  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
