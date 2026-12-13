import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing position-type clause is not a must-have skill", () => {
  for (const tail of ["full-time position", "part-time position", "contract position", "temporary position", "permanent position", "seasonal position", "full-time", "part-time", "full time", "full-time role", "contract", "temporary", "permanent"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing hiring-arrangement clause is not a must-have skill", () => {
  for (const tail of ["contract to hire", "contract-to-hire", "temp to perm", "direct hire", "w2 only", "1099 contract", "c2c", "corp to corp", "w2", "1099"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("contract negotiation").must)
    .toEqual([...onlySql, { skill: "contract_negotiation", level: 2 }]);
  expect(post("contract management").must)
    .toEqual([...onlySql, { skill: "contract_management", level: 2 }]);
  expect(post("direct marketing").must)
    .toEqual([...onlySql, { skill: "direct_marketing", level: 2 }]);
  expect(post("temporary staffing").must)
    .toEqual([...onlySql, { skill: "temporary_staffing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
