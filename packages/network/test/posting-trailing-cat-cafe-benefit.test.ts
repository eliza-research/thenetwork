import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cat cafe benefit", "cat cafe benefit program", "cat cafe provided benefit", "cat cafe allowance benefit", "cat cafe stipend benefit", "cat cafe coverage benefit", "cat cafe perk benefit program", "cat cafe access benefit program", "cat cafe benefit provided", "employee cat cafe benefit", "cat cafe benefit program provided", "cat cafe benefits", "cat cafe benefit included", "cat cafe benefit package", "includes cat cafe benefit", "free cat cafe benefit", "cat cafe benefit-program", "cat-cafe benefit-program", "cat cafe benefit plan", "cat cafe benefit offered", "cat cafe benefits program", "cat cafe-benefit", "cat-cafe benefit", "cat-cafe-benefit", "cat cafe-benefit program", "cat cafe benefits package", "employee cat cafe benefits", "cat cafe benefits included", "cat-cafe benefits", "cat cafe benefits plan", "cat cafe benefits offered", "includes cat cafe benefits", "free cat cafe benefits", "a cat cafe benefit", "the cat cafe benefit", "(cat cafe benefit)", "cat cafe benefit?", "cat cafe benefit:", "cat cafe benefits program provided", "cat\u2013cafe benefit", "a cat cafe benefits", "the cat cafe benefits", "free cat cafe benefits program", "includes cat cafe benefit program", "free cat cafe benefit program", "cat cafe benefit available", "cat cafe benefits available", "employee cat cafe benefits program", "our cat cafe benefit", "with cat cafe benefit", "cat cafe\u2013benefit", "cat cafe benefit for employees", "cat cafe benefits for employees", "cat cafe benefit for all employees", "cat cafe benefits for all employees", "cat cafe benefit for staff", "cat cafe benefits for staff", "cat cafe benefit for all staff", "cat cafe benefits for all workers", "cat cafe benefits for all team members", "cat cafe benefit for all colleagues", "cat cafe benefits for all colleagues", "cat cafe benefit for all teammates", "cat cafe benefits for all teammates", "cat cafe benefit for all personnel", "cat cafe benefits for all personnel", "cat cafe benefits for all members", "cat cafe benefit for all members", "cat cafe benefit program for employees", "cat cafe benefits program for employees", "cat cafe benefit plan for staff", "cat cafe benefits plan for staff", "cat cafe benefit program for staff", "cat cafe benefit plan for employees", "cat cafe benefits program for staff", "cat cafe benefits plan for employees", "cat cafe benefit for our staff", "cat cafe benefits for our staff", "cat cafe benefit for our team", "cat cafe benefits for our team", "cat cafe benefit for our employees", "employee cat cafe benefit program", "employee cat cafe benefit plan", "employees cat cafe benefit program", "staff cat cafe benefit program", "monthly cat cafe benefit", "monthly cat cafe benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cat cafe benefits for all staff", "cat\u2014cafe benefit", "cat cafe\u2014benefit", "cat\u2014cafe benefits", "cat cafe\u2014benefits", "cat\u2013cafe benefits", "cat cafe\u2013benefits", "cat cafe-benefits", "cat-cafe-benefits", "cat cafe-benefits program", "cat-cafe benefits program", "cat-cafe benefit program", "cat-cafe benefit plan", "cat-cafe benefits plan", "cat cafe benefit programs", "cat cafe benefits programs", "cat cafe benefits-program", "cat\u2013cafe benefit program", "cat\u2014cafe benefit program", "a cat cafe benefit program", "the cat cafe benefit program", "a cat cafe benefits program", "cat\u2013cafe\u2013benefit", "cat\u2013cafe\u2013benefits", "cat\u2014cafe\u2014benefit", "cat cafe benefit for team", "cat cafe benefits for team", "cat cafe benefit for the team", "cat cafe benefits for the team", "including cat cafe benefit", "including cat cafe benefits", "includes a cat cafe benefit", "includes the cat cafe benefit", "including a cat cafe benefit", "including the cat cafe benefit", "your cat cafe benefit", "cat cafe benefit packages", "cat cafe benefit plans", "cat cafe benefits packages", "cat cafe benefits plans", "cat cafe benefit for everyone", "cat cafe benefits for everyone", "cat cafe benefit for members", "cat cafe benefit for workers", "cat\u2014cafe\u2014benefits", "cat cafe benefit for team members", "cat cafe benefits for team members", "cat cafe benefit for the team members", "cat cafe benefits for the team members", "cat cafe benefit for all team members", "cat cafe benefit for colleagues", "cat cafe benefits for colleagues", "cat cafe benefit for teammates", "cat cafe benefits for teammates", "cat cafe benefits for workers", "cat cafe benefit for all workers", "cat cafe benefit for personnel", "cat cafe benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cat cafe benefit.").must).toEqual(onlySql);
  expect(post("cat  cafe benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
