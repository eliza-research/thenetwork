import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["welcome kit", "welcome kits", "new hire kit", "new-hire kit", "swag", "perks"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["great perks", "office perks"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("kit assembly").must).toEqual([...onlySql, { skill: "kit_assembly", level: 2 }]);
  expect(post("merchandising").must).toEqual([...onlySql, { skill: "merchandising", level: 2 }]);
  expect(post("brand management").must).toEqual([...onlySql, { skill: "brand_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
