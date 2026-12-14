import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["office cleaning benefit", "office cleaning benefit program", "office cleaning provided benefit", "office cleaning allowance benefit", "office cleaning stipend benefit", "office cleaning coverage benefit", "office cleaning perk benefit program", "office cleaning access benefit program", "office cleaning benefit provided", "employee office cleaning benefit", "office cleaning benefit program provided", "office cleaning benefits", "office cleaning benefit included", "office cleaning benefit package", "includes office cleaning benefit", "free office cleaning benefit", "office cleaning benefit-program", "office-cleaning benefit-program", "office cleaning benefit plan", "office cleaning benefit offered", "office cleaning benefits program", "office cleaning-benefit", "office-cleaning benefit", "office-cleaning-benefit", "office cleaning-benefit program", "office cleaning benefits package", "employee office cleaning benefits", "office cleaning benefits included", "office-cleaning benefits", "office cleaning benefits plan", "office cleaning benefits offered", "includes office cleaning benefits", "free office cleaning benefits", "a office cleaning benefit", "the office cleaning benefit", "(office cleaning benefit)", "office cleaning benefit?", "office cleaning benefit:", "office\u2013cleaning benefit", "a office cleaning benefits", "the office cleaning benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free office cleaning benefits program", "includes office cleaning benefit program", "free office cleaning benefit program", "office cleaning benefit available", "office cleaning benefits available", "our office cleaning benefit", "with office cleaning benefit", "office cleaning\u2013benefit", "office cleaning benefit for employees", "office cleaning benefits for employees", "office cleaning benefit for staff", "office cleaning benefits for staff", "office cleaning benefit for all staff", "office cleaning benefits for all staff", "office\u2014cleaning benefit", "office cleaning\u2014benefit", "office\u2014cleaning benefits", "office cleaning\u2014benefits", "office\u2013cleaning benefits", "office cleaning\u2013benefits", "office cleaning-benefits", "office-cleaning-benefits", "office cleaning-benefits program", "office-cleaning benefits program", "office cleaning benefit for all employees", "office cleaning benefits for all employees", "office-cleaning benefit program", "office-cleaning benefit plan", "office-cleaning benefits plan", "office cleaning benefit programs", "office cleaning benefits programs", "office cleaning benefits-program", "office\u2013cleaning benefit program", "office\u2014cleaning benefit program", "a office cleaning benefit program", "the office cleaning benefit program", "a office cleaning benefits program", "office\u2013cleaning\u2013benefit", "office\u2013cleaning\u2013benefits", "office\u2014cleaning\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("office cleaning benefit.").must).toEqual(onlySql);
  expect(post("office  cleaning benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
