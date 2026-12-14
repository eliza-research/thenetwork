import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["steel toe boots benefit", "steel-toe boots provided benefit", "steel toe boots benefit program", "safety boots provided benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["steel toe boot allowance benefit", "steel toe boots stipend benefit", "steel toe boots coverage benefit", "steel toe boots perk benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up form", () => {
  expect(post("steel-toe boots benefit").must, "steel-toe boots benefit").toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("safety training").must).toEqual([...onlySql, { skill: "safety_training", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
