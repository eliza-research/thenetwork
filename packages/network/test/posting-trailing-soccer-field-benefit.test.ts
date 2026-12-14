import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["soccer field benefit", "soccer field benefit program", "soccer field provided benefit", "soccer field allowance benefit", "soccer field stipend benefit", "soccer field coverage benefit", "soccer field perk benefit program", "soccer field access benefit program", "soccer field benefit provided", "employee soccer field benefit", "soccer field benefit program provided", "soccer field benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["soccer field benefit included", "soccer-field benefit", "soccer-field benefit program", "soccer field benefit package", "includes soccer field benefit", "free soccer field benefit", "soccer field benefit-program", "soccer-field benefit-program", "soccer field-benefit", "soccer-field-benefit", "soccer field-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("soccer field benefit.").must).toEqual(onlySql);
  expect(post("soccer  field benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("sports coaching").must).toEqual([...onlySql, { skill: "sports_coaching", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
