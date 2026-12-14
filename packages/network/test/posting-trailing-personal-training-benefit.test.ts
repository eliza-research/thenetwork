import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["personal training benefit", "personal training benefit program", "personal training provided benefit", "personal training allowance benefit", "personal training stipend benefit", "personal training coverage benefit", "personal training perk benefit program", "personal training access benefit program", "personal training benefit provided", "employee personal training benefit", "personal training benefits", "personal training benefit included", "personal-training benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["personal-training benefit program", "personal training benefit package", "includes personal training benefit", "free personal training benefit", "personal training benefit-program", "personal-training benefit-program", "personal training-benefit", "personal-training-benefit", "personal training-benefit program", "personal training benefit plan", "personal training benefit offered", "personal training benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("personal training benefit.").must).toEqual(onlySql);
  expect(post("personal  training benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
