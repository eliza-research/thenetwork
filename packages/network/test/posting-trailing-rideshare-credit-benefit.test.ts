import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rideshare credit benefit", "rideshare credit benefit program", "rideshare credit provided benefit", "rideshare credit allowance benefit", "rideshare credit stipend benefit", "rideshare credit coverage benefit", "rideshare credit perk benefit program", "rideshare credit access benefit program", "rideshare credit benefit provided", "employee rideshare credit benefit", "rideshare credit benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["rideshare credit benefit included", "rideshare-credit benefit", "rideshare-credit benefit program", "rideshare credit benefit package", "includes rideshare credit benefit", "free rideshare credit benefit", "rideshare credit benefit-program", "rideshare-credit benefit-program", "rideshare credit-benefit", "rideshare-credit-benefit", "rideshare credit-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rideshare credit benefit.").must).toEqual(onlySql);
  expect(post("rideshare  credit benefit").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["rideshare credit benefit plan", "rideshare credit benefit offered", "rideshare credit benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
