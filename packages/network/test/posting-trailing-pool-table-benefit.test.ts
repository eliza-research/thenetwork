import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pool table benefit", "pool table benefit program", "pool table provided benefit", "pool table allowance benefit", "pool table stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pool table coverage benefit", "pool table perk benefit program", "pool table access benefit program", "pool table benefit provided", "employee pool table benefit", "pool table benefit program provided", "pool table benefits", "pool table benefit included", "pool-table benefit", "pool-table benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("pool table benefit.").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
