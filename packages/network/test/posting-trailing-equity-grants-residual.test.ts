import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["equity grants", "equity compensation", "restricted stock grant", "rsu grant"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["rsu grants", "stock grant", "stock grants", "restricted stock grants"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("equity research").must).toEqual([...onlySql, { skill: "equity_research", level: 2 }]);
  expect(post("stock analysis").must).toEqual([...onlySql, { skill: "stock_analysis", level: 2 }]);
  expect(post("financial modeling").must).toEqual([...onlySql, { skill: "financial_modeling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
