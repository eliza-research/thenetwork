import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["private office benefit", "private office benefit program", "private office provided benefit", "private office allowance benefit", "private office stipend benefit", "private office coverage benefit", "private office perk benefit program", "private office access benefit program", "private office benefit provided", "employee private office benefit", "private office benefit program provided", "private office benefits", "private office benefit included", "private office benefit package", "includes private office benefit", "free private office benefit", "private office benefit-program", "private-office benefit-program", "private office benefit plan", "private office benefit offered", "private office benefits program", "private office-benefit", "private-office benefit", "private-office-benefit", "private office-benefit program", "private office benefits package", "employee private office benefits", "private office benefits included", "private-office benefits", "private office benefits plan", "private office benefits offered", "includes private office benefits", "free private office benefits", "a private office benefit", "private office benefits for all employees", "private-office benefit program", "private-office benefit plan", "private-office benefits plan", "private office benefit programs", "private office benefits programs", "private office benefits-program", "private\u2013office benefit program", "private\u2014office benefit program", "a private office benefit program", "the private office benefit program", "a private office benefits program", "private\u2013office\u2013benefit", "private\u2013office\u2013benefits", "private\u2014office\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the private office benefit", "(private office benefit)", "private office benefit?", "private office benefit:", "private office benefits program provided", "private\u2013office benefit", "a private office benefits", "the private office benefits", "free private office benefits program", "includes private office benefit program", "free private office benefit program", "private office benefit available", "private office benefits available", "employee private office benefits program", "our private office benefit", "with private office benefit", "private office\u2013benefit", "private office benefit for employees", "private office benefits for employees", "private office benefit for all employees", "private office benefit for staff", "private office benefits for staff", "private office benefit for all staff", "private office benefits for all staff", "private\u2014office benefit", "private office\u2014benefit", "private\u2014office benefits", "private office\u2014benefits", "private\u2013office benefits", "private office\u2013benefits", "private office-benefits", "private-office-benefits", "private office-benefits program", "private-office benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("private office benefit.").must).toEqual(onlySql);
  expect(post("private  office benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
