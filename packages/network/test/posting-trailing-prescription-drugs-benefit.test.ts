import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["prescription drugs benefit", "prescription drugs benefit program", "prescription drugs provided benefit", "prescription drugs allowance benefit", "prescription drugs stipend benefit", "prescription drugs coverage benefit", "prescription drugs perk benefit program", "prescription drugs benefit provided", "employee prescription drugs benefit", "prescription drugs benefits", "prescription drugs benefit included", "prescription drugs benefit package", "includes prescription drugs benefit", "free prescription drugs benefit", "prescription drugs benefit-program", "prescription-drugs benefit-program", "prescription drugs benefit plan", "prescription drugs benefit offered", "prescription drugs benefits program", "prescription drugs-benefit", "prescription-drugs benefit", "prescription-drugs-benefit", "prescription drugs-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["prescription drugs benefits package", "employee prescription drugs benefits", "prescription drugs benefits included", "prescription-drugs benefits", "prescription drugs benefits plan", "prescription drugs benefits offered", "includes prescription drugs benefits", "free prescription drugs benefits", "a prescription drugs benefit", "the prescription drugs benefit", "(prescription drugs benefit)", "prescription drugs benefit?", "prescription drugs benefit:", "prescription\u2013drugs benefit", "a prescription drugs benefits", "the prescription drugs benefits", "free prescription drugs benefits program", "free prescription drugs benefit program", "prescription drugs benefit available", "prescription drugs benefits available", "our prescription drugs benefit", "with prescription drugs benefit", "prescription drugs\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("prescription drugs benefit.").must).toEqual(onlySql);
  expect(post("prescription  drugs benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
