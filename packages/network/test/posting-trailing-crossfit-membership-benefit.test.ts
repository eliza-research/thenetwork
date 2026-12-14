import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["crossfit membership benefit", "crossfit membership benefit program", "crossfit membership provided benefit", "crossfit membership allowance benefit", "crossfit membership stipend benefit", "crossfit membership coverage benefit", "crossfit membership perk benefit program", "crossfit membership benefit provided", "employee crossfit membership benefit", "crossfit membership benefits", "crossfit membership benefit included", "crossfit-membership benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["crossfit-membership benefit program", "crossfit membership benefit package", "includes crossfit membership benefit", "free crossfit membership benefit", "crossfit membership benefit-program", "crossfit-membership benefit-program", "crossfit membership-benefit", "crossfit-membership-benefit", "crossfit membership-benefit program", "crossfit membership benefit plan", "crossfit membership benefit offered", "crossfit membership benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("crossfit membership benefit.").must).toEqual(onlySql);
  expect(post("crossfit  membership benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
