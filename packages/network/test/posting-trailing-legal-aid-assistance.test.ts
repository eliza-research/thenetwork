import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["legal aid", "legal assistance", "legal aid program", "legal assistance program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["legal services benefit", "legal services program", "free legal aid", "free legal assistance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("contract drafting").must).toEqual([...onlySql, { skill: "contract_drafting", level: 2 }]);
  expect(post("litigation support").must).toEqual([...onlySql, { skill: "litigation_support", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

test("review follow-up forms", () => {
  for (const tail of ["legal aid benefit", "legal assistance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
  expect(post("legal aid").must).toEqual([...onlySql, { skill: "legal_aid", level: 2 }]);
  expect(post("legal assistance").must).toEqual([...onlySql, { skill: "legal_assistance", level: 2 }]);
});
