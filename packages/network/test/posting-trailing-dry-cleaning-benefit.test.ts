import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dry cleaning benefit program provided", "dry cleaning allowance benefit program", "dry cleaning stipend benefit program", "dry cleaning service benefit provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["laundry dry cleaning benefit program", "dry cleaning credit benefit program", "dry cleaning benefit coverage program", "dry cleaning perk benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up form", () => {
  expect(post("dry cleaning benefit").must, "dry cleaning benefit").toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("laundry operations").must).toEqual([...onlySql, { skill: "laundry_operations", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
