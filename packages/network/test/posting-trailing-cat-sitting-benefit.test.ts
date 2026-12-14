import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cat sitting benefit", "cat sitting benefit program", "cat sitting provided benefit", "cat sitting allowance benefit", "cat sitting stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cat sitting coverage benefit", "cat sitting perk benefit program", "cat sitting access benefit program", "cat sitting benefit provided", "employee cat sitting benefit", "cat sitting benefit program provided", "cat sitting benefits", "cat sitting benefit included", "cat-sitting benefit", "cat-sitting benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("cat sitting benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["cat sitting-benefit", "cat-sitting-benefit", "cat sitting benefit-program", "cat-sitting benefit-program", "cat sitting-benefit program", "cat sitting benefit package", "includes cat sitting benefit", "free cat sitting benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("animal care").must).toEqual([...onlySql, { skill: "animal_care", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
