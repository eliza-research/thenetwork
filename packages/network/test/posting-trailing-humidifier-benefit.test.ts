import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["humidifier benefit", "humidifier benefit program", "humidifier provided benefit", "humidifier allowance benefit", "humidifier stipend benefit", "humidifier coverage benefit", "humidifier perk benefit program", "humidifier access benefit program", "humidifier benefit provided", "employee humidifier benefit", "humidifier benefit program provided", "humidifier benefits", "humidifier benefit included", "humidifier benefit package", "includes humidifier benefit", "free humidifier benefit", "humidifier benefit-program", "humidifier benefit plan", "humidifier benefit offered", "humidifier benefits program", "humidifier-benefit", "humidifier-benefit program", "humidifier benefits package", "employee humidifier benefits", "humidifier benefits included", "humidifier benefits plan", "humidifier benefits offered", "includes humidifier benefits", "humidifier benefit programs", "humidifier benefits programs", "humidifier benefits-program", "a humidifier benefit program", "the humidifier benefit program", "a humidifier benefits program", "humidifier\u2013benefit", "humidifier\u2013benefits", "humidifier\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free humidifier benefits", "a humidifier benefit", "the humidifier benefit", "(humidifier benefit)", "humidifier benefit?", "humidifier benefit:", "humidifier benefits program provided", "a humidifier benefits", "the humidifier benefits", "free humidifier benefits program", "includes humidifier benefit program", "free humidifier benefit program", "humidifier benefit available", "humidifier benefits available", "employee humidifier benefits program", "our humidifier benefit", "with humidifier benefit", "humidifier benefit for employees", "humidifier benefits for employees", "humidifier benefit for all employees", "humidifier benefits for all employees", "humidifier benefit for staff", "humidifier benefits for staff", "humidifier benefit for all staff", "humidifier benefits for all staff", "humidifier-benefits", "humidifier-benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("humidifier benefit.").must).toEqual(onlySql);
  expect(post("humidifier  benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
