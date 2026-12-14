import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["yoga room benefit", "yoga room benefit program", "yoga room provided benefit", "yoga room allowance benefit", "yoga room stipend benefit", "yoga room coverage benefit", "yoga room perk benefit program", "yoga room access benefit program", "yoga room benefit provided", "employee yoga room benefit", "yoga room benefit program provided", "yoga room benefits", "yoga room benefit included", "yoga room benefit package", "includes yoga room benefit", "free yoga room benefit", "yoga room benefit-program", "yoga-room benefit-program", "yoga room benefit plan", "yoga room benefit offered", "yoga room benefits program", "yoga room-benefit", "yoga-room benefit", "yoga-room-benefit", "yoga room-benefit program", "yoga room benefits package", "employee yoga room benefits", "yoga room benefits included", "yoga-room benefits", "yoga room benefits plan", "yoga room benefits offered", "includes yoga room benefits", "free yoga room benefits", "a yoga room benefit", "the yoga room benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(yoga room benefit)", "yoga room benefit?", "yoga room benefit:", "yoga room benefits program provided", "yoga\u2013room benefit", "a yoga room benefits", "the yoga room benefits", "free yoga room benefits program", "includes yoga room benefit program", "free yoga room benefit program", "yoga room benefit available", "yoga room benefits available", "employee yoga room benefits program", "our yoga room benefit", "with yoga room benefit", "yoga room\u2013benefit", "yoga room benefit for employees", "yoga room benefits for employees", "yoga room benefit for all employees", "yoga room benefits for all employees", "yoga room benefit for staff", "yoga room benefits for staff", "yoga room benefit for all staff", "yoga room benefits for all staff", "yoga\u2014room benefit", "yoga room\u2014benefit", "yoga\u2014room benefits", "yoga room\u2014benefits", "yoga\u2013room benefits", "yoga room\u2013benefits", "yoga room-benefits", "yoga-room-benefits", "yoga room-benefits program", "yoga-room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("yoga room benefit.").must).toEqual(onlySql);
  expect(post("yoga  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
