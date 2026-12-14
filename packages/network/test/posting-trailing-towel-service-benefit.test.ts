import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["towel service benefit", "towel service benefit program", "towel service provided benefit", "towel service allowance benefit", "towel service stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["towel service coverage benefit", "towel service perk benefit program", "towel service access benefit program", "towel service benefit provided", "employee towel service benefit", "towel service benefit program provided", "towel service benefits", "towel service benefit included", "towel-service benefit", "towel-service benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("towel service benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["towel service-benefit", "towel-service-benefit", "towel service benefit-program", "towel-service benefit-program", "towel service-benefit program", "towel service benefit package", "includes towel service benefit", "free towel service benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
