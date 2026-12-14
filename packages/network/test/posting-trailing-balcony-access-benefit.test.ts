import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["balcony access benefit", "balcony access benefit program", "balcony access provided benefit", "balcony access allowance benefit", "balcony access stipend benefit", "balcony access coverage benefit", "balcony access perk benefit program", "balcony access access benefit program", "balcony access benefit provided", "employee balcony access benefit", "balcony access benefit program provided", "balcony access benefits", "balcony access benefit included", "balcony access benefit package", "includes balcony access benefit", "free balcony access benefit", "balcony access benefit-program", "balcony-access benefit-program", "balcony access benefit plan", "balcony access benefit offered", "balcony access benefits program", "balcony access-benefit", "balcony-access benefit", "balcony-access-benefit", "balcony access-benefit program", "balcony access benefits package", "employee balcony access benefits", "balcony access benefits included", "balcony-access benefits", "balcony access benefits plan", "balcony access benefits offered", "includes balcony access benefits", "free balcony access benefits", "a balcony access benefit", "the balcony access benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(balcony access benefit)", "balcony access benefit?", "balcony access benefit:", "balcony access benefits program provided", "balcony\u2013access benefit", "a balcony access benefits", "the balcony access benefits", "free balcony access benefits program", "includes balcony access benefit program", "free balcony access benefit program", "balcony access benefit available", "balcony access benefits available", "employee balcony access benefits program", "our balcony access benefit", "with balcony access benefit", "balcony access\u2013benefit", "balcony access benefit for employees", "balcony access benefits for employees", "balcony access benefit for all employees", "balcony access benefit for staff", "balcony access benefits for staff", "balcony access benefit for all staff", "balcony access benefits for all staff", "balcony\u2014access benefit", "balcony access\u2014benefit", "balcony\u2014access benefits", "balcony access\u2014benefits", "balcony\u2013access benefits", "balcony access\u2013benefits", "balcony access-benefits", "balcony-access-benefits", "balcony access-benefits program", "balcony-access benefits program", "balcony access benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("balcony access benefit.").must).toEqual(onlySql);
  expect(post("balcony  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
