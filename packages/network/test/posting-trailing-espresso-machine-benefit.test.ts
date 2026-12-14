import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["espresso machine benefit", "espresso machine benefit program", "espresso machine provided benefit", "espresso machine allowance benefit", "espresso machine stipend benefit", "espresso machine coverage benefit", "espresso machine perk benefit program", "espresso machine access benefit program", "espresso machine benefit provided", "employee espresso machine benefit", "espresso machine benefits", "espresso machine benefit included", "espresso machine benefit package", "includes espresso machine benefit", "free espresso machine benefit", "espresso machine benefit-program", "espresso-machine benefit-program", "espresso machine benefit plan", "espresso machine benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["espresso machine benefits program", "espresso machine-benefit", "espresso-machine benefit", "espresso-machine-benefit", "espresso machine-benefit program", "espresso machine benefits package", "employee espresso machine benefits", "espresso machine benefits included", "espresso-machine benefits", "espresso machine benefits plan", "espresso machine benefits offered", "includes espresso machine benefits", "free espresso machine benefits", "a espresso machine benefit", "the espresso machine benefit", "(espresso machine benefit)", "espresso machine benefit?", "espresso machine benefit:", "espresso\u2013machine benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("espresso machine benefit.").must).toEqual(onlySql);
  expect(post("espresso  machine benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
