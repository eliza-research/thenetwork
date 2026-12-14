import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bagel mondays benefit", "bagel mondays benefit program", "bagel mondays provided benefit", "bagel mondays allowance benefit", "bagel mondays stipend benefit", "bagel mondays coverage benefit", "bagel mondays perk benefit program", "bagel mondays access benefit program", "bagel mondays benefit provided", "employee bagel mondays benefit", "bagel mondays benefit program provided", "bagel mondays benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["bagel mondays benefit included", "bagel-mondays benefit", "bagel-mondays benefit program", "bagel mondays benefit package", "includes bagel mondays benefit", "free bagel mondays benefit", "bagel mondays benefit-program", "bagel-mondays benefit-program", "bagel mondays-benefit", "bagel-mondays-benefit", "bagel mondays-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bagel mondays benefit.").must).toEqual(onlySql);
  expect(post("bagel  mondays benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
