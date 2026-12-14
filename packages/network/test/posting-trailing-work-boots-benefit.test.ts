import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["work boots benefit", "work boots benefit program", "work boots provided benefit", "work boots allowance benefit", "work boots stipend benefit", "work boots coverage benefit", "work boots perk benefit program", "work boots access benefit program", "work boots benefit provided", "employee work boots benefit", "work boots benefit program provided", "work boots benefits", "work boots benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["work-boots benefit", "work-boots benefit program", "work boots benefit package", "includes work boots benefit", "free work boots benefit", "work boots benefit-program", "work-boots benefit-program", "work boots-benefit", "work-boots-benefit", "work boots-benefit program", "work boots benefit plan", "work boots benefit offered", "work boots benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("work boots benefit.").must).toEqual(onlySql);
  expect(post("work  boots benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
