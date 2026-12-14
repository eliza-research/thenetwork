import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hot spring benefit", "hot spring benefit program", "hot spring provided benefit", "hot spring allowance benefit", "hot spring stipend benefit", "hot spring coverage benefit", "hot spring perk benefit program", "hot spring access benefit program", "hot spring benefit provided", "employee hot spring benefit", "hot spring benefit program provided", "hot spring benefits", "hot spring benefit included", "hot spring benefit package", "includes hot spring benefit", "free hot spring benefit", "hot spring benefit-program", "hot-spring benefit-program", "hot spring benefit plan", "hot spring benefit offered", "hot spring benefits program", "hot spring-benefit", "hot-spring benefit", "hot-spring-benefit", "hot spring-benefit program", "hot spring benefits package", "employee hot spring benefits", "hot spring benefits included", "hot-spring benefits", "hot spring benefits plan", "hot spring benefits offered", "includes hot spring benefits", "free hot spring benefits", "a hot spring benefit", "the hot spring benefit", "(hot spring benefit)", "hot spring benefit?", "hot spring benefit:", "hot spring benefits program provided", "hot\u2013spring benefit", "a hot spring benefits", "the hot spring benefits", "free hot spring benefits program", "includes hot spring benefit program", "free hot spring benefit program", "hot spring benefit available", "hot spring benefits available", "employee hot spring benefits program", "our hot spring benefit", "with hot spring benefit", "hot spring\u2013benefit", "hot spring benefit for employees", "hot spring benefits for employees", "hot spring benefit for all employees", "hot spring benefits for all employees", "hot spring benefit for staff", "hot spring benefits for staff", "hot spring benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hot spring benefits for all staff", "hot\u2014spring benefit", "hot spring\u2014benefit", "hot\u2014spring benefits", "hot spring\u2014benefits", "hot\u2013spring benefits", "hot spring\u2013benefits", "hot spring-benefits", "hot-spring-benefits", "hot spring-benefits program", "hot-spring benefits program", "hot-spring benefit program", "hot-spring benefit plan", "hot-spring benefits plan", "hot spring benefit programs", "hot spring benefits programs", "hot spring benefits-program", "hot\u2013spring benefit program", "hot\u2014spring benefit program", "a hot spring benefit program", "the hot spring benefit program", "a hot spring benefits program", "hot\u2013spring\u2013benefit", "hot\u2013spring\u2013benefits", "hot\u2014spring\u2014benefit", "hot spring benefit for team", "hot spring benefits for team", "hot spring benefit for the team", "hot spring benefits for the team", "including hot spring benefit", "including hot spring benefits", "includes a hot spring benefit", "includes the hot spring benefit", "including a hot spring benefit", "including the hot spring benefit", "your hot spring benefit", "hot spring benefit packages", "hot spring benefit plans", "hot spring benefits packages", "hot spring benefits plans", "hot spring benefit for everyone", "hot spring benefits for everyone", "hot spring benefit for members", "hot spring benefit for workers", "hot\u2014spring\u2014benefits", "hot spring benefit for team members", "hot spring benefits for team members", "hot spring benefit for the team members", "hot spring benefits for the team members", "hot spring benefit for all team members", "hot spring benefit for colleagues", "hot spring benefits for colleagues", "hot spring benefit for teammates", "hot spring benefits for teammates", "hot spring benefits for workers", "hot spring benefit for all workers", "hot spring benefit for personnel", "hot spring benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hot spring benefit.").must).toEqual(onlySql);
  expect(post("hot  spring benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
