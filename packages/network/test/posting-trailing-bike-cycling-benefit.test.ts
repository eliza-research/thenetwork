import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bike stipend", "bike allowance", "cycling benefit", "bicycle allowance", "bike benefit", "cycling stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["bicycle stipend", "bike reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("bike repair").must).toEqual([...onlySql, { skill: "bike_repair", level: 2 }]);
  expect(post("cycling coaching").must).toEqual([...onlySql, { skill: "cycling_coaching", level: 2 }]);
  expect(post("bicycle maintenance").must).toEqual([...onlySql, { skill: "bicycle_maintenance", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
