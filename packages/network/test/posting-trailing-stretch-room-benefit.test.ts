import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["stretch room benefit", "stretch room benefit program", "stretch room provided benefit", "stretch room allowance benefit", "stretch room stipend benefit", "stretch room coverage benefit", "stretch room perk benefit program", "stretch room access benefit program", "stretch room benefit provided", "employee stretch room benefit", "stretch room benefit program provided", "stretch room benefits", "stretch room benefit included", "stretch room benefit package", "includes stretch room benefit", "free stretch room benefit", "stretch room benefit-program", "stretch-room benefit-program", "stretch room benefit plan", "stretch room benefit offered", "stretch room benefits program", "stretch room-benefit", "stretch-room benefit", "stretch-room-benefit", "stretch room-benefit program", "stretch room benefits package", "employee stretch room benefits", "stretch room benefits included", "stretch-room benefits", "stretch room benefits plan", "stretch room benefits offered", "includes stretch room benefits", "free stretch room benefits", "a stretch room benefit", "the stretch room benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(stretch room benefit)", "stretch room benefit?", "stretch room benefit:", "stretch room benefits program provided", "stretch\u2013room benefit", "a stretch room benefits", "the stretch room benefits", "free stretch room benefits program", "includes stretch room benefit program", "free stretch room benefit program", "stretch room benefit available", "stretch room benefits available", "employee stretch room benefits program", "our stretch room benefit", "with stretch room benefit", "stretch room\u2013benefit", "stretch room benefit for employees", "stretch room benefits for employees", "stretch room benefit for all employees", "stretch room benefits for all employees", "stretch room benefit for staff", "stretch room benefits for staff", "stretch room benefit for all staff", "stretch room benefits for all staff", "stretch\u2014room benefit", "stretch room\u2014benefit", "stretch\u2014room benefits", "stretch room\u2014benefits", "stretch\u2013room benefits", "stretch room\u2013benefits", "stretch room-benefits", "stretch-room-benefits", "stretch room-benefits program", "stretch-room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("stretch room benefit.").must).toEqual(onlySql);
  expect(post("stretch  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
