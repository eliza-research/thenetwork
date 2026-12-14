import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["electricity credit benefit", "electricity credit benefit program", "electricity credit provided benefit", "electricity credit allowance benefit", "electricity credit stipend benefit", "electricity credit coverage benefit", "electricity credit perk benefit program", "electricity credit benefit provided", "employee electricity credit benefit", "electricity credit benefits", "electricity credit benefit included", "electricity credit benefit package", "includes electricity credit benefit", "free electricity credit benefit", "electricity credit benefit-program", "electricity-credit benefit-program", "electricity credit benefit plan", "electricity credit benefit offered", "electricity credit benefits program", "electricity credit-benefit", "electricity-credit benefit", "electricity-credit-benefit", "electricity credit-benefit program", "electricity credit benefits package", "employee electricity credit benefits", "electricity credit benefits included", "electricity-credit benefits", "electricity credit benefits plan", "electricity credit benefits offered", "includes electricity credit benefits", "free electricity credit benefits", "a electricity credit benefit", "the electricity credit benefit", "(electricity credit benefit)", "electricity credit benefit?", "electricity credit benefit:", "electricity\u2013credit benefit", "a electricity credit benefits", "the electricity credit benefits", "free electricity credit benefits program", "free electricity credit benefit program", "electricity credit benefit available", "electricity credit benefits available", "our electricity credit benefit", "with electricity credit benefit", "electricity credit\u2013benefit", "electricity credit benefit for employees", "electricity credit benefit for staff", "electricity credit benefits for staff", "electricity credit benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["electricity\u2014credit benefit", "electricity credit\u2014benefit", "electricity\u2014credit benefits", "electricity credit\u2014benefits", "electricity\u2013credit benefits", "electricity credit\u2013benefits", "electricity credit-benefits", "electricity-credit-benefits", "electricity credit-benefits program", "electricity-credit benefits program", "electricity credit benefit for all employees", "electricity credit benefits for all employees", "electricity-credit benefit program", "electricity-credit benefit plan", "electricity-credit benefits plan", "electricity credit benefit programs", "electricity credit benefits programs", "electricity credit benefits-program", "electricity\u2013credit benefit program", "electricity\u2014credit benefit program", "a electricity credit benefit program", "the electricity credit benefit program", "a electricity credit benefits program", "electricity\u2013credit\u2013benefit", "electricity\u2013credit\u2013benefits", "electricity\u2014credit\u2014benefit", "electricity credit benefit for team", "electricity credit benefits for team", "electricity credit benefit for the team", "electricity credit benefits for the team", "including electricity credit benefit", "including electricity credit benefits", "includes a electricity credit benefit", "includes the electricity credit benefit", "including a electricity credit benefit", "including the electricity credit benefit", "your electricity credit benefit", "electricity credit benefit packages", "electricity credit benefit plans", "electricity credit benefits packages", "electricity credit benefits plans", "electricity credit benefit for everyone", "electricity credit benefits for everyone", "electricity credit benefit for members", "electricity credit benefit for workers", "electricity\u2014credit\u2014benefits", "electricity credit benefit for teammates", "electricity credit benefits for workers", "electricity credit benefit for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("electricity credit benefit.").must).toEqual(onlySql);
  expect(post("electricity  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
