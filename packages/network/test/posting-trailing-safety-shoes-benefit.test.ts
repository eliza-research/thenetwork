import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["safety shoes benefit", "safety shoes benefit program", "safety shoes provided benefit", "safety shoes allowance benefit", "safety shoes stipend benefit", "safety shoes coverage benefit", "safety shoes perk benefit program", "safety shoes access benefit program", "safety shoes benefit provided", "employee safety shoes benefit", "safety shoes benefit program provided", "safety shoes benefits", "safety shoes benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["safety-shoes benefit", "safety-shoes benefit program", "safety shoes benefit package", "includes safety shoes benefit", "free safety shoes benefit", "safety shoes benefit-program", "safety-shoes benefit-program", "safety shoes-benefit", "safety-shoes-benefit", "safety shoes-benefit program", "safety shoes benefit plan", "safety shoes benefit offered", "safety shoes benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("safety shoes benefit.").must).toEqual(onlySql);
  expect(post("safety  shoes benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
