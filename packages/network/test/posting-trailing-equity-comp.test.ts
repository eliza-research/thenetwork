import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing equity clause is not a must-have skill", () => {
  for (const tail of ["stock options", "equity package", "profit sharing", "rsus", "restricted stock units", "espp", "employee stock purchase plan"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing commission, bonus or premium-pay clause is not a must-have skill", () => {
  for (const tail of ["commission structure", "uncapped commission", "performance bonuses", "quarterly bonuses", "annual bonus", "bonus potential", "overtime pay", "holiday pay", "equity", "bonus", "commission"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("equity research").must)
    .toEqual([...onlySql, { skill: "equity_research", level: 2 }]);
  expect(post("stock analysis").must)
    .toEqual([...onlySql, { skill: "stock_analysis", level: 2 }]);
  expect(post("commission sales").must)
    .toEqual([...onlySql, { skill: "commission_sales", level: 2 }]);
  expect(post("bonus calculation").must)
    .toEqual([...onlySql, { skill: "bonus_calculation", level: 2 }]);
  expect(post("overtime scheduling").must)
    .toEqual([...onlySql, { skill: "overtime_scheduling", level: 2 }]);
  expect(post("holiday planning").must)
    .toEqual([...onlySql, { skill: "holiday_planning", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
