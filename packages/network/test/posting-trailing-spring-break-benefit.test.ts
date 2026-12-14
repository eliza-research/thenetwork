import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["spring break benefit", "spring break benefit program", "spring break provided benefit", "spring break allowance benefit", "spring break stipend benefit", "spring break coverage benefit", "spring break perk benefit program", "spring break access benefit program", "spring break benefit provided", "employee spring break benefit", "spring break benefit program provided", "spring break benefits", "spring break benefit included", "spring break benefit package", "includes spring break benefit", "free spring break benefit", "spring break benefit-program", "spring-break benefit-program", "spring break benefit plan", "spring break benefit offered", "spring break benefits program", "spring break-benefit", "spring-break benefit", "spring-break-benefit", "spring break-benefit program", "spring break benefits package", "employee spring break benefits", "spring break benefits included", "spring-break benefits", "spring break benefits plan", "spring break benefits offered", "includes spring break benefits", "free spring break benefits", "a spring break benefit", "the spring break benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(spring break benefit)", "spring break benefit?", "spring break benefit:", "spring break benefits program provided", "spring\u2013break benefit", "a spring break benefits", "the spring break benefits", "free spring break benefits program", "includes spring break benefit program", "free spring break benefit program", "spring break benefit available", "spring break benefits available", "employee spring break benefits program", "our spring break benefit", "with spring break benefit", "spring break\u2013benefit", "spring break benefit for employees", "spring break benefits for employees", "spring break benefit for all employees", "spring break benefits for all employees", "spring break benefit for staff", "spring break benefits for staff", "spring break benefit for all staff", "spring break benefits for all staff", "spring\u2014break benefit", "spring break\u2014benefit", "spring\u2014break benefits", "spring break\u2014benefits", "spring\u2013break benefits", "spring break\u2013benefits", "spring break-benefits", "spring-break-benefits", "spring break-benefits program", "spring-break benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("spring break benefit.").must).toEqual(onlySql);
  expect(post("spring  break benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
