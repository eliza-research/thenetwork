import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flu shot benefit", "flu shot benefit program", "flu shot provided benefit", "flu shot allowance benefit", "flu shot stipend benefit", "flu shot coverage benefit", "flu shot perk benefit program", "flu shot access benefit program", "flu shot benefit provided", "employee flu shot benefit", "flu shot benefit program provided", "flu shot benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["flu shot benefit included", "flu-shot benefit", "flu-shot benefit program", "flu shot benefit package", "includes flu shot benefit", "free flu shot benefit", "flu shot benefit-program", "flu-shot benefit-program", "flu shot-benefit", "flu-shot-benefit", "flu shot-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("flu shot benefit.").must).toEqual(onlySql);
  expect(post("flu  shot benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
