import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["yoga studio benefit", "yoga studio benefit program", "yoga studio provided benefit", "yoga studio allowance benefit", "yoga studio stipend benefit", "yoga studio coverage benefit", "yoga studio perk benefit program", "yoga studio access benefit program", "yoga studio benefit provided", "employee yoga studio benefit", "yoga studio benefit program provided", "yoga studio benefits", "yoga studio benefit included", "yoga studio benefit package", "includes yoga studio benefit", "free yoga studio benefit", "yoga studio benefit-program", "yoga-studio benefit-program", "yoga studio benefit plan", "yoga studio benefit offered", "yoga studio benefits program", "yoga studio-benefit", "yoga-studio benefit", "yoga-studio-benefit", "yoga studio-benefit program", "yoga studio benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee yoga studio benefits", "yoga studio benefits included", "yoga-studio benefits", "yoga studio benefits plan", "yoga studio benefits offered", "includes yoga studio benefits", "free yoga studio benefits", "a yoga studio benefit", "the yoga studio benefit", "(yoga studio benefit)", "yoga studio benefit?", "yoga studio benefit:", "yoga studio benefits program provided", "yoga\u2013studio benefit", "a yoga studio benefits", "the yoga studio benefits", "free yoga studio benefits program", "includes yoga studio benefit program", "free yoga studio benefit program", "yoga studio benefit available", "yoga studio benefits available", "employee yoga studio benefits program", "our yoga studio benefit", "with yoga studio benefit", "yoga studio\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("yoga studio benefit.").must).toEqual(onlySql);
  expect(post("yoga  studio benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
