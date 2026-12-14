import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["moving expenses benefit", "moving expenses benefit program", "moving expenses provided benefit", "moving expenses allowance benefit", "moving expenses stipend benefit", "moving expenses coverage benefit", "moving expenses perk benefit program", "moving expenses access benefit program", "moving expenses benefit provided", "employee moving expenses benefit", "moving expenses benefit program provided", "moving expenses benefits", "moving expenses benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["moving-expenses benefit", "moving-expenses benefit program", "moving expenses benefit package", "includes moving expenses benefit", "free moving expenses benefit", "moving expenses benefit-program", "moving-expenses benefit-program", "moving expenses-benefit", "moving-expenses-benefit", "moving expenses-benefit program", "moving expenses benefit plan", "moving expenses benefit offered", "moving expenses benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("moving expenses benefit.").must).toEqual(onlySql);
  expect(post("moving  expenses benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
