import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["webinar pass benefit", "webinar pass benefit program", "webinar pass provided benefit", "webinar pass allowance benefit", "webinar pass stipend benefit", "webinar pass coverage benefit", "webinar pass perk benefit program", "webinar pass access benefit program", "webinar pass benefit provided", "employee webinar pass benefit", "webinar pass benefit program provided", "webinar pass benefits", "webinar pass benefit included", "webinar pass benefit package", "includes webinar pass benefit", "free webinar pass benefit", "webinar pass benefit-program", "webinar-pass benefit-program", "webinar pass benefit plan", "webinar pass benefit offered", "webinar pass benefits program", "webinar pass-benefit", "webinar-pass benefit", "webinar-pass-benefit", "webinar pass-benefit program", "webinar pass benefits package", "employee webinar pass benefits", "webinar pass benefits included", "webinar-pass benefits", "webinar pass benefits plan", "webinar pass benefits offered", "includes webinar pass benefits", "free webinar pass benefits", "a webinar pass benefit", "the webinar pass benefit", "(webinar pass benefit)", "webinar pass benefit?", "webinar pass benefit:", "webinar pass benefits program provided", "webinar\u2013pass benefit", "a webinar pass benefits", "the webinar pass benefits", "free webinar pass benefits program", "includes webinar pass benefit program", "free webinar pass benefit program", "webinar pass benefit available", "webinar pass benefits available", "employee webinar pass benefits program", "our webinar pass benefit", "with webinar pass benefit", "webinar pass\u2013benefit", "webinar pass benefit for employees", "webinar pass benefits for employees", "webinar pass benefit for all employees", "webinar pass benefits for all employees", "webinar pass benefit for staff", "webinar pass benefits for staff", "webinar pass benefit for all staff", "webinar pass benefits for all staff", "webinar\u2014pass benefit", "webinar pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["webinar\u2014pass benefits", "webinar pass\u2014benefits", "webinar\u2013pass benefits", "webinar pass\u2013benefits", "webinar pass-benefits", "webinar-pass-benefits", "webinar pass-benefits program", "webinar-pass benefits program", "webinar-pass benefit program", "webinar-pass benefit plan", "webinar-pass benefits plan", "webinar pass benefit programs", "webinar pass benefits programs", "webinar pass benefits-program", "webinar\u2013pass benefit program", "webinar\u2014pass benefit program", "a webinar pass benefit program", "the webinar pass benefit program", "a webinar pass benefits program", "webinar\u2013pass\u2013benefit", "webinar\u2013pass\u2013benefits", "webinar\u2014pass\u2014benefit", "webinar pass benefit for team", "webinar pass benefits for team", "webinar pass benefit for the team", "webinar pass benefits for the team", "including webinar pass benefit", "including webinar pass benefits", "includes a webinar pass benefit", "includes the webinar pass benefit", "including a webinar pass benefit", "including the webinar pass benefit", "your webinar pass benefit", "webinar pass benefit packages", "webinar pass benefit plans", "webinar pass benefits packages", "webinar pass benefits plans", "webinar pass benefit for everyone", "webinar pass benefits for everyone", "webinar pass benefit for members", "webinar pass benefit for workers", "webinar\u2014pass\u2014benefits", "webinar pass benefit for team members", "webinar pass benefits for team members", "webinar pass benefit for colleagues", "webinar pass benefits for colleagues", "webinar pass benefit for teammates", "webinar pass benefits for teammates", "webinar pass benefits for workers", "webinar pass benefit for all workers", "webinar pass benefit for personnel", "webinar pass benefits for personnel", "webinar pass benefits for all workers", "webinar pass benefit for all colleagues", "webinar pass benefits for all colleagues", "webinar pass benefit for all teammates", "webinar pass benefits for all teammates", "webinar pass benefit for all personnel", "webinar pass benefits for all personnel", "webinar pass benefits for all members", "webinar pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("webinar pass benefit.").must).toEqual(onlySql);
  expect(post("webinar  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
