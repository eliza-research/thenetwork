import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["profit-sharing", "profit sharing plan", "profit-sharing plan", "profit sharing program", "espp program", "employee stock purchase"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["stock purchase plan", "profit-sharing program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("profit analysis").must).toEqual([...onlySql, { skill: "profit_analysis", level: 2 }]);
  expect(post("stock administration").must).toEqual([...onlySql, { skill: "stock_administration", level: 2 }]);
  expect(post("equity accounting").must).toEqual([...onlySql, { skill: "equity_accounting", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
