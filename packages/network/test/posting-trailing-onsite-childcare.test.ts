import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["on-site childcare", "onsite daycare", "on-site daycare", "subsidized childcare", "backup childcare", "emergency childcare"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["childcare center"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("childcare management").must).toEqual([...onlySql, { skill: "childcare_management", level: 2 }]);
  expect(post("daycare administration").must).toEqual([...onlySql, { skill: "daycare_administration", level: 2 }]);
  expect(post("early childhood education").must).toEqual([...onlySql, { skill: "early_childhood_education", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
