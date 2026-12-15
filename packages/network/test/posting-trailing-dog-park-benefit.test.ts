import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dog park benefit", "dog park benefit program", "dog park provided benefit", "dog park allowance benefit", "dog park stipend benefit", "dog park coverage benefit", "dog park perk benefit program", "dog park access benefit program", "dog park benefit provided", "employee dog park benefit", "dog park benefit program provided", "dog park benefits", "dog park benefit included", "dog park benefit package", "includes dog park benefit", "free dog park benefit", "dog park benefit-program", "dog-park benefit-program", "dog park benefit plan", "dog park benefit offered", "dog park benefits program", "dog park-benefit", "dog-park benefit", "dog-park-benefit", "dog park-benefit program", "dog park benefits package", "employee dog park benefits", "dog park benefits included", "dog-park benefits", "dog park benefits plan", "dog park benefits offered", "includes dog park benefits", "free dog park benefits", "a dog park benefit", "the dog park benefit", "(dog park benefit)", "dog park benefit?", "dog park benefit:", "dog park benefits program provided", "dog\u2013park benefit", "a dog park benefits", "the dog park benefits", "free dog park benefits program", "includes dog park benefit program", "free dog park benefit program", "dog park benefit available", "dog park benefits available", "employee dog park benefits program", "our dog park benefit", "with dog park benefit", "dog park\u2013benefit", "dog park benefit for employees", "dog park benefits for employees", "dog park benefit for all employees", "dog park benefits for all employees", "dog park benefit for staff", "dog park benefits for staff", "dog park benefit for all staff", "dog park benefits for all workers", "dog park benefits for all team members", "dog park benefit for all colleagues", "dog park benefits for all colleagues", "dog park benefit for all teammates", "dog park benefits for all teammates", "dog park benefit for all personnel", "dog park benefits for all personnel", "dog park benefits for all members", "dog park benefit for all members", "dog park benefit program for employees", "dog park benefits program for employees", "dog park benefit plan for staff", "dog park benefits plan for staff", "dog park benefit program for staff", "dog park benefit plan for employees", "dog park benefits program for staff", "dog park benefits plan for employees", "dog park benefit for our staff", "dog park benefits for our staff", "dog park benefit for our team", "dog park benefits for our team", "dog park benefit for our employees", "employee dog park benefit program", "employee dog park benefit plan", "employees dog park benefit program", "staff dog park benefit program", "monthly dog park benefit", "monthly dog park benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dog park benefits for all staff", "dog\u2014park benefit", "dog park\u2014benefit", "dog\u2014park benefits", "dog park\u2014benefits", "dog\u2013park benefits", "dog park\u2013benefits", "dog park-benefits", "dog-park-benefits", "dog park-benefits program", "dog-park benefits program", "dog-park benefit program", "dog-park benefit plan", "dog-park benefits plan", "dog park benefit programs", "dog park benefits programs", "dog park benefits-program", "dog\u2013park benefit program", "dog\u2014park benefit program", "a dog park benefit program", "the dog park benefit program", "a dog park benefits program", "dog\u2013park\u2013benefit", "dog\u2013park\u2013benefits", "dog\u2014park\u2014benefit", "dog park benefit for team", "dog park benefits for team", "dog park benefit for the team", "dog park benefits for the team", "including dog park benefit", "including dog park benefits", "includes a dog park benefit", "includes the dog park benefit", "including a dog park benefit", "including the dog park benefit", "your dog park benefit", "dog park benefit packages", "dog park benefit plans", "dog park benefits packages", "dog park benefits plans", "dog park benefit for everyone", "dog park benefits for everyone", "dog park benefit for members", "dog park benefit for workers", "dog\u2014park\u2014benefits", "dog park benefit for team members", "dog park benefits for team members", "dog park benefit for the team members", "dog park benefits for the team members", "dog park benefit for all team members", "dog park benefit for colleagues", "dog park benefits for colleagues", "dog park benefit for teammates", "dog park benefits for teammates", "dog park benefits for workers", "dog park benefit for all workers", "dog park benefit for personnel", "dog park benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dog park benefit.").must).toEqual(onlySql);
  expect(post("dog  park benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
