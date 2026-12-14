import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["swim lessons benefit", "swim lessons benefit program", "swim lessons provided benefit", "swim lessons allowance benefit", "swim lessons stipend benefit", "swim lessons coverage benefit", "swim lessons perk benefit program", "swim lessons access benefit program", "swim lessons benefit provided", "employee swim lessons benefit", "swim lessons benefit program provided", "swim lessons benefits", "swim lessons benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["swim-lessons benefit", "swim-lessons benefit program", "swim lessons benefit package", "includes swim lessons benefit", "free swim lessons benefit", "swim lessons benefit-program", "swim-lessons benefit-program", "swim lessons-benefit", "swim-lessons-benefit", "swim lessons-benefit program", "swim lessons benefit plan", "swim lessons benefit offered", "swim lessons benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("swim lessons benefit.").must).toEqual(onlySql);
  expect(post("swim  lessons benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
