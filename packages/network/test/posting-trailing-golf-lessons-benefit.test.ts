import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["golf lessons benefit", "golf lessons benefit program", "golf lessons provided benefit", "golf lessons allowance benefit", "golf lessons stipend benefit", "golf lessons coverage benefit", "golf lessons perk benefit program", "golf lessons access benefit program", "golf lessons benefit provided", "employee golf lessons benefit", "golf lessons benefit program provided", "golf lessons benefits", "golf lessons benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["golf-lessons benefit", "golf-lessons benefit program", "golf lessons benefit package", "includes golf lessons benefit", "free golf lessons benefit", "golf lessons benefit-program", "golf-lessons benefit-program", "golf lessons-benefit", "golf-lessons-benefit", "golf lessons-benefit program", "golf lessons benefit plan", "golf lessons benefit offered", "golf lessons benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("golf lessons benefit.").must).toEqual(onlySql);
  expect(post("golf  lessons benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
