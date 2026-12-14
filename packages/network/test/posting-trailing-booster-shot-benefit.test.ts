import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["booster shot benefit", "booster shot benefit program", "booster shot provided benefit", "booster shot allowance benefit", "booster shot stipend benefit", "booster shot coverage benefit", "booster shot perk benefit program", "booster shot access benefit program", "booster shot benefit provided", "employee booster shot benefit", "booster shot benefit program provided", "booster shot benefits", "booster shot benefit included", "booster shot benefit package", "includes booster shot benefit", "free booster shot benefit", "booster shot benefit-program", "booster-shot benefit-program", "booster shot benefit plan", "booster shot benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["booster shot benefits program", "booster shot-benefit", "booster-shot benefit", "booster-shot-benefit", "booster shot-benefit program", "booster shot benefits package", "employee booster shot benefits", "booster shot benefits included", "booster-shot benefits", "booster shot benefits plan", "booster shot benefits offered", "includes booster shot benefits", "free booster shot benefits", "a booster shot benefit", "the booster shot benefit", "(booster shot benefit)", "booster shot benefit?", "booster shot benefit:", "booster shot benefits program provided", "booster\u2013shot benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("booster shot benefit.").must).toEqual(onlySql);
  expect(post("booster  shot benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
