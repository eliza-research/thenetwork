import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["childcare center benefit", "childcare center benefit program", "childcare center provided benefit", "childcare center allowance benefit", "childcare center stipend benefit", "childcare center coverage benefit", "childcare center perk benefit program", "childcare center access benefit program", "childcare center benefit provided", "employee childcare center benefit", "childcare center benefits", "childcare center benefit included", "childcare-center benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["childcare-center benefit program", "childcare center benefit package", "includes childcare center benefit", "free childcare center benefit", "childcare center benefit-program", "childcare-center benefit-program", "childcare center-benefit", "childcare-center-benefit", "childcare center-benefit program", "childcare center benefit plan", "childcare center benefit offered", "childcare center benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("childcare center benefit.").must).toEqual(onlySql);
  expect(post("childcare  center benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
