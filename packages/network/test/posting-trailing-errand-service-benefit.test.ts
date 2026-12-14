import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["errand service benefit", "errand service benefit program", "errand service provided benefit", "errand service allowance benefit", "errand service stipend benefit", "errand service coverage benefit", "errand service perk benefit program", "errand service access benefit program", "errand service benefit provided", "employee errand service benefit", "errand service benefit program provided", "errand service benefits", "errand service benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["errand-service benefit", "errand-service benefit program", "errand service benefit package", "includes errand service benefit", "free errand service benefit", "errand service benefit-program", "errand-service benefit-program", "errand service-benefit", "errand-service-benefit", "errand service-benefit program", "errand service benefit plan", "errand service benefit offered", "errand service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("errand service benefit.").must).toEqual(onlySql);
  expect(post("errand  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
