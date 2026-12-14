import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["paid vacation benefit", "paid vacation benefit program", "paid vacation provided benefit", "paid vacation allowance benefit", "paid vacation stipend benefit", "paid vacation coverage benefit", "paid vacation perk benefit program", "paid vacation access benefit program", "paid vacation benefit provided", "employee paid vacation benefit", "paid vacation benefit program provided", "paid vacation benefits", "paid vacation benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["paid-vacation benefit", "paid-vacation benefit program", "paid vacation benefit package", "includes paid vacation benefit", "free paid vacation benefit", "paid vacation benefit-program", "paid-vacation benefit-program", "paid vacation-benefit", "paid-vacation-benefit", "paid vacation-benefit program", "paid vacation benefit plan", "paid vacation benefit offered", "paid vacation benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("paid vacation benefit.").must).toEqual(onlySql);
  expect(post("paid  vacation benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
