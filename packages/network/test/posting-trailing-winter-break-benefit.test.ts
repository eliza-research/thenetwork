import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["winter break benefit", "winter break benefit program", "winter break provided benefit", "winter break allowance benefit", "winter break stipend benefit", "winter break coverage benefit", "winter break perk benefit program", "winter break access benefit program", "winter break benefit provided", "employee winter break benefit", "winter break benefit program provided", "winter break benefits", "winter break benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["winter-break benefit", "winter-break benefit program", "winter break benefit package", "includes winter break benefit", "free winter break benefit", "winter break benefit-program", "winter-break benefit-program", "winter break-benefit", "winter-break-benefit", "winter break-benefit program", "winter break benefit plan", "winter break benefit offered", "winter break benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("winter break benefit.").must).toEqual(onlySql);
  expect(post("winter  break benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
