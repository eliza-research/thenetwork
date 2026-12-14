import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["eldercare support benefit", "eldercare support benefit program", "eldercare support provided benefit", "eldercare support allowance benefit", "eldercare support stipend benefit", "eldercare support coverage benefit", "eldercare support perk benefit program", "eldercare support access benefit program", "eldercare support benefit provided", "employee eldercare support benefit", "eldercare support benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["eldercare support benefit included", "eldercare-support benefit", "eldercare-support benefit program", "eldercare support benefit package", "includes eldercare support benefit", "free eldercare support benefit", "eldercare support benefit-program", "eldercare-support benefit-program", "eldercare support-benefit", "eldercare-support-benefit", "eldercare support-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("eldercare support benefit.").must).toEqual(onlySql);
  expect(post("eldercare  support benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
