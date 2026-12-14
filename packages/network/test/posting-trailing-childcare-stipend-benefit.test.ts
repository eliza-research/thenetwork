import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["childcare stipend benefit", "childcare stipend benefit program", "childcare stipend provided benefit", "childcare stipend allowance benefit", "childcare stipend stipend benefit", "childcare stipend coverage benefit", "childcare stipend perk benefit program", "childcare stipend access benefit program", "childcare stipend benefit provided", "employee childcare stipend benefit", "childcare stipend benefits", "childcare stipend benefit included", "childcare stipend benefit package", "includes childcare stipend benefit", "free childcare stipend benefit", "childcare stipend benefit-program", "childcare-stipend benefit-program", "childcare stipend benefit plan", "childcare stipend benefit offered", "childcare stipend benefits program", "childcare stipend-benefit", "childcare-stipend benefit", "childcare-stipend-benefit", "childcare stipend-benefit program", "childcare stipend benefits package", "employee childcare stipend benefits", "childcare stipend benefits included", "childcare-stipend benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["childcare stipend benefits plan", "childcare stipend benefits offered", "includes childcare stipend benefits", "free childcare stipend benefits", "a childcare stipend benefit", "the childcare stipend benefit", "(childcare stipend benefit)", "childcare stipend benefit?", "childcare stipend benefit:", "childcare\u2013stipend benefit", "a childcare stipend benefits", "the childcare stipend benefits", "free childcare stipend benefits program", "free childcare stipend benefit program", "childcare stipend benefit available", "childcare stipend benefits available", "our childcare stipend benefit", "with childcare stipend benefit", "childcare stipend\u2013benefit", "childcare stipend benefit for employees", "childcare stipend benefits for employees", "childcare stipend benefit for staff", "childcare stipend benefits for staff", "childcare stipend benefit for all staff", "childcare stipend benefits for all staff", "childcare\u2014stipend benefit", "childcare stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("childcare stipend benefit.").must).toEqual(onlySql);
  expect(post("childcare  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
