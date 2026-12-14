import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wellness allowance benefit", "wellness allowance benefit program", "wellness allowance provided benefit", "wellness allowance allowance benefit", "wellness allowance stipend benefit", "wellness allowance coverage benefit", "wellness allowance perk benefit program", "wellness allowance benefit provided", "employee wellness allowance benefit", "wellness allowance benefits", "wellness allowance benefit included", "wellness-allowance benefit", "wellness-allowance benefit program", "wellness allowance benefit package", "includes wellness allowance benefit", "free wellness allowance benefit", "wellness allowance benefit-program", "wellness-allowance benefit-program", "wellness allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["wellness-allowance-benefit", "wellness allowance-benefit program", "wellness allowance benefit plan", "wellness allowance benefit offered", "wellness allowance benefits program", "wellness allowance benefits package", "employee wellness allowance benefits", "wellness allowance benefits included", "wellness-allowance benefits", "wellness allowance benefits plan", "wellness allowance benefits offered", "includes wellness allowance benefits", "free wellness allowance benefits", "a wellness allowance benefit", "the wellness allowance benefit", "(wellness allowance benefit)", "wellness allowance benefit?", "wellness allowance benefit:", "wellness\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wellness allowance benefit.").must).toEqual(onlySql);
  expect(post("wellness  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
