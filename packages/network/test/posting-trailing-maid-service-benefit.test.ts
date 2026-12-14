import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["maid service benefit", "maid service benefit program", "maid service provided benefit", "maid service allowance benefit", "maid service stipend benefit", "maid service coverage benefit", "maid service perk benefit program", "maid service access benefit program", "maid service benefit provided", "employee maid service benefit", "maid service benefit program provided", "maid service benefits", "maid service benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["maid-service benefit", "maid-service benefit program", "maid service benefit package", "includes maid service benefit", "free maid service benefit", "maid service benefit-program", "maid-service benefit-program", "maid service-benefit", "maid-service-benefit", "maid service-benefit program", "maid service benefit plan", "maid service benefit offered", "maid service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("maid service benefit.").must).toEqual(onlySql);
  expect(post("maid  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
