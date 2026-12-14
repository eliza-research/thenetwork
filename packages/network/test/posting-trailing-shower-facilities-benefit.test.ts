import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["shower facilities benefit", "shower facilities benefit program", "shower facilities provided benefit", "shower facilities allowance benefit", "shower facilities stipend benefit", "shower facilities coverage benefit", "shower facilities perk benefit program", "shower facilities access benefit program", "shower facilities benefit provided", "employee shower facilities benefit", "shower facilities benefits", "shower facilities benefit included", "shower facilities benefit package", "includes shower facilities benefit", "free shower facilities benefit", "shower facilities benefit-program", "shower-facilities benefit-program", "shower facilities benefit plan", "shower facilities benefit offered", "shower facilities benefits program", "shower facilities-benefit", "shower-facilities benefit", "shower-facilities-benefit", "shower facilities-benefit program", "shower facilities benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee shower facilities benefits", "shower facilities benefits included", "shower-facilities benefits", "shower facilities benefits plan", "shower facilities benefits offered", "includes shower facilities benefits", "free shower facilities benefits", "a shower facilities benefit", "the shower facilities benefit", "(shower facilities benefit)", "shower facilities benefit?", "shower facilities benefit:", "shower\u2013facilities benefit", "a shower facilities benefits", "the shower facilities benefits", "free shower facilities benefits program", "free shower facilities benefit program", "shower facilities benefit available", "shower facilities benefits available", "our shower facilities benefit", "with shower facilities benefit", "shower facilities\u2013benefit", "shower facilities benefit for employees", "shower facilities benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("shower facilities benefit.").must).toEqual(onlySql);
  expect(post("shower  facilities benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
