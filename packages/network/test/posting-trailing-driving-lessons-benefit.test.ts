import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["driving lessons benefit", "driving lessons benefit program", "driving lessons provided benefit", "driving lessons allowance benefit", "driving lessons stipend benefit", "driving lessons coverage benefit", "driving lessons perk benefit program", "driving lessons access benefit program", "driving lessons benefit provided", "employee driving lessons benefit", "driving lessons benefit program provided", "driving lessons benefits", "driving lessons benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["driving-lessons benefit", "driving-lessons benefit program", "driving lessons benefit package", "includes driving lessons benefit", "free driving lessons benefit", "driving lessons benefit-program", "driving-lessons benefit-program", "driving lessons-benefit", "driving-lessons-benefit", "driving lessons-benefit program", "driving lessons benefit plan", "driving lessons benefit offered", "driving lessons benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("driving lessons benefit.").must).toEqual(onlySql);
  expect(post("driving  lessons benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
