import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["workshop pass benefit", "workshop pass benefit program", "workshop pass provided benefit", "workshop pass allowance benefit", "workshop pass stipend benefit", "workshop pass coverage benefit", "workshop pass perk benefit program", "workshop pass access benefit program", "workshop pass benefit provided", "employee workshop pass benefit", "workshop pass benefit program provided", "workshop pass benefits", "workshop pass benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["workshop-pass benefit", "workshop-pass benefit program", "workshop pass benefit package", "includes workshop pass benefit", "free workshop pass benefit", "workshop pass benefit-program", "workshop-pass benefit-program", "workshop pass-benefit", "workshop-pass-benefit", "workshop pass-benefit program", "workshop pass benefit plan", "workshop pass benefit offered", "workshop pass benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("workshop pass benefit.").must).toEqual(onlySql);
  expect(post("workshop  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
