import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mail service benefit", "mail service benefit program", "mail service provided benefit", "mail service allowance benefit", "mail service stipend benefit", "mail service coverage benefit", "mail service perk benefit program", "mail service access benefit program", "mail service benefit provided", "employee mail service benefit", "mail service benefit program provided", "mail service benefits", "mail service benefit included", "mail service benefit package", "includes mail service benefit", "free mail service benefit", "mail service benefit-program", "mail-service benefit-program", "mail service benefit plan", "mail service benefit offered", "mail service benefits program", "mail service-benefit", "mail-service benefit", "mail-service-benefit", "mail service-benefit program", "mail service benefits package", "employee mail service benefits", "mail service benefits included", "mail-service benefits", "mail service benefits plan", "mail service benefits offered", "includes mail service benefits", "free mail service benefits", "a mail service benefit", "the mail service benefit", "(mail service benefit)", "mail service benefit?", "mail service benefit:", "mail service benefits program provided", "mail\u2013service benefit", "a mail service benefits", "the mail service benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free mail service benefits program", "includes mail service benefit program", "free mail service benefit program", "mail service benefit available", "mail service benefits available", "employee mail service benefits program", "our mail service benefit", "with mail service benefit", "mail service\u2013benefit", "mail service benefit for employees", "mail service benefits for employees", "mail service benefit for all employees", "mail service benefits for all employees", "mail service benefit for staff", "mail service benefits for staff", "mail service benefit for all staff", "mail service benefits for all staff", "mail\u2014service benefit", "mail service\u2014benefit", "mail\u2014service benefits", "mail service\u2014benefits", "mail\u2013service benefits", "mail service\u2013benefits", "mail service-benefits", "mail-service-benefits", "mail service-benefits program", "mail-service benefits program", "mail-service benefit program", "mail-service benefit plan", "mail-service benefits plan", "mail service benefit programs", "mail service benefits programs", "mail service benefits-program", "mail\u2013service benefit program", "mail\u2014service benefit program", "a mail service benefit program", "the mail service benefit program", "a mail service benefits program", "mail\u2013service\u2013benefit", "mail\u2013service\u2013benefits", "mail\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mail service benefit.").must).toEqual(onlySql);
  expect(post("mail  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
