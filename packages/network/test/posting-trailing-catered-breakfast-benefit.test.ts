import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["catered breakfast benefit", "catered breakfast benefit program", "catered breakfast provided benefit", "catered breakfast allowance benefit", "catered breakfast stipend benefit", "catered breakfast coverage benefit", "catered breakfast perk benefit program", "catered breakfast access benefit program", "catered breakfast benefit provided", "employee catered breakfast benefit", "catered breakfast benefits", "catered breakfast benefit included", "catered breakfast benefit package", "includes catered breakfast benefit", "free catered breakfast benefit", "catered breakfast benefit-program", "catered-breakfast benefit-program", "catered breakfast benefit plan", "catered breakfast benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["catered breakfast benefits program", "catered breakfast-benefit", "catered-breakfast benefit", "catered-breakfast-benefit", "catered breakfast-benefit program", "catered breakfast benefits package", "employee catered breakfast benefits", "catered breakfast benefits included", "catered-breakfast benefits", "catered breakfast benefits plan", "catered breakfast benefits offered", "includes catered breakfast benefits", "free catered breakfast benefits", "a catered breakfast benefit", "the catered breakfast benefit", "(catered breakfast benefit)", "catered breakfast benefit?", "catered breakfast benefit:", "catered\u2013breakfast benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("catered breakfast benefit.").must).toEqual(onlySql);
  expect(post("catered  breakfast benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
