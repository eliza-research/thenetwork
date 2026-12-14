import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["childcare allowance benefit", "childcare allowance benefit program", "childcare allowance provided benefit", "childcare allowance allowance benefit", "childcare allowance stipend benefit", "childcare allowance coverage benefit", "childcare allowance perk benefit program", "childcare allowance benefit provided", "employee childcare allowance benefit", "childcare allowance benefits", "childcare allowance benefit included", "childcare allowance benefit package", "includes childcare allowance benefit", "free childcare allowance benefit", "childcare allowance benefit-program", "childcare-allowance benefit-program", "childcare allowance benefit plan", "childcare allowance benefit offered", "childcare allowance benefits program", "childcare allowance-benefit", "childcare-allowance benefit", "childcare-allowance-benefit", "childcare allowance-benefit program", "childcare allowance benefits package", "employee childcare allowance benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["childcare allowance benefits included", "childcare-allowance benefits", "childcare allowance benefits plan", "childcare allowance benefits offered", "includes childcare allowance benefits", "free childcare allowance benefits", "a childcare allowance benefit", "the childcare allowance benefit", "(childcare allowance benefit)", "childcare allowance benefit?", "childcare allowance benefit:", "childcare\u2013allowance benefit", "a childcare allowance benefits", "the childcare allowance benefits", "free childcare allowance benefit program", "childcare allowance benefit available", "childcare allowance benefits available", "our childcare allowance benefit", "with childcare allowance benefit", "childcare allowance\u2013benefit", "childcare allowance benefit for staff", "childcare allowance benefits for staff", "childcare\u2014allowance benefit", "childcare allowance\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("childcare allowance benefit.").must).toEqual(onlySql);
  expect(post("childcare  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
