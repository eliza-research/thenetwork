import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rideshare stipend", "rideshare stipends", "uber stipend", "lyft stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["rideshare allowance", "uber allowance", "lyft allowance", "transportation credits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("transportation planning").must).toEqual([...onlySql, { skill: "transportation_planning", level: 2 }]);
  expect(post("fleet operations").must).toEqual([...onlySql, { skill: "fleet_operations", level: 2 }]);
  expect(post("logistics coordination").must).toEqual([...onlySql, { skill: "logistics_coordination", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
