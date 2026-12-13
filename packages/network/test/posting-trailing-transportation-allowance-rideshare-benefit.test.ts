import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["transportation allowance", "transportation benefit", "commuter stipend", "rideshare benefit", "rideshare credits", "uber credits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lyft credits", "rideshare credit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("transportation planning").must).toEqual([...onlySql, { skill: "transportation_planning", level: 2 }]);
  expect(post("rideshare operations").must).toEqual([...onlySql, { skill: "rideshare_operations", level: 2 }]);
  expect(post("commuter services").must).toEqual([...onlySql, { skill: "commuter_services", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
