import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["office plants benefit", "office plants benefit program", "office plants provided benefit", "office plants allowance benefit", "office plants stipend benefit", "office plants coverage benefit", "office plants perk benefit program", "office plants access benefit program", "office plants benefit provided", "employee office plants benefit", "office plants benefit program provided", "office plants benefits", "office plants benefit included", "office plants benefit package", "includes office plants benefit", "free office plants benefit", "office plants benefit-program", "office-plants benefit-program", "office plants benefit plan", "office plants benefit offered", "office plants benefits program", "office plants-benefit", "office-plants benefit", "office-plants-benefit", "office plants-benefit program", "office plants benefits package", "employee office plants benefits", "office plants benefits included", "office-plants benefits", "office plants benefits plan", "office plants benefits offered", "includes office plants benefits", "free office plants benefits", "a office plants benefit", "the office plants benefit", "(office plants benefit)", "office plants benefit?", "office plants benefit:", "office plants benefits program provided", "office\u2013plants benefit", "a office plants benefits", "the office plants benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free office plants benefits program", "includes office plants benefit program", "free office plants benefit program", "office plants benefit available", "office plants benefits available", "employee office plants benefits program", "our office plants benefit", "with office plants benefit", "office plants\u2013benefit", "office plants benefit for employees", "office plants benefits for employees", "office plants benefit for all employees", "office plants benefits for all employees", "office plants benefit for staff", "office plants benefits for staff", "office plants benefit for all staff", "office plants benefits for all staff", "office\u2014plants benefit", "office plants\u2014benefit", "office\u2014plants benefits", "office plants\u2014benefits", "office\u2013plants benefits", "office plants\u2013benefits", "office plants-benefits", "office-plants-benefits", "office plants-benefits program", "office-plants benefits program", "office-plants benefit program", "office-plants benefit plan", "office-plants benefits plan", "office plants benefit programs", "office plants benefits programs", "office plants benefits-program", "office\u2013plants benefit program", "office\u2014plants benefit program", "a office plants benefit program", "the office plants benefit program", "a office plants benefits program", "office\u2013plants\u2013benefit", "office\u2013plants\u2013benefits", "office\u2014plants\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("office plants benefit.").must).toEqual(onlySql);
  expect(post("office  plants benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
