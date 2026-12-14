import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rooftop pool benefit", "rooftop pool benefit program", "rooftop pool provided benefit", "rooftop pool allowance benefit", "rooftop pool stipend benefit", "rooftop pool coverage benefit", "rooftop pool perk benefit program", "rooftop pool access benefit program", "rooftop pool benefit provided", "employee rooftop pool benefit", "rooftop pool benefit program provided", "rooftop pool benefits", "rooftop pool benefit included", "rooftop pool benefit package", "includes rooftop pool benefit", "free rooftop pool benefit", "rooftop pool benefit-program", "rooftop-pool benefit-program", "rooftop pool benefit plan", "rooftop pool benefit offered", "rooftop pool benefits program", "rooftop pool-benefit", "rooftop-pool benefit", "rooftop-pool-benefit", "rooftop pool-benefit program", "rooftop pool benefits package", "employee rooftop pool benefits", "rooftop pool benefits included", "rooftop-pool benefits", "rooftop pool benefits plan", "rooftop pool benefits offered", "includes rooftop pool benefits", "free rooftop pool benefits", "a rooftop pool benefit", "the rooftop pool benefit", "(rooftop pool benefit)", "rooftop pool benefit?", "rooftop pool benefit:", "rooftop pool benefits program provided", "rooftop\u2013pool benefit", "a rooftop pool benefits", "the rooftop pool benefits", "free rooftop pool benefits program", "includes rooftop pool benefit program", "free rooftop pool benefit program", "rooftop pool benefit available", "rooftop pool benefits available", "employee rooftop pool benefits program", "our rooftop pool benefit", "with rooftop pool benefit", "rooftop pool\u2013benefit", "rooftop pool benefit for employees", "rooftop pool benefits for employees", "rooftop pool benefit for all employees", "rooftop pool benefits for all employees", "rooftop pool benefit for staff", "rooftop pool benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["rooftop pool benefit for all staff", "rooftop pool benefits for all staff", "rooftop\u2014pool benefit", "rooftop pool\u2014benefit", "rooftop\u2014pool benefits", "rooftop pool\u2014benefits", "rooftop\u2013pool benefits", "rooftop pool\u2013benefits", "rooftop pool-benefits", "rooftop-pool-benefits", "rooftop pool-benefits program", "rooftop-pool benefits program", "rooftop-pool benefit program", "rooftop-pool benefit plan", "rooftop-pool benefits plan", "rooftop pool benefit programs", "rooftop pool benefits programs", "rooftop pool benefits-program", "rooftop\u2013pool benefit program", "rooftop\u2014pool benefit program", "a rooftop pool benefit program", "the rooftop pool benefit program", "a rooftop pool benefits program", "rooftop\u2013pool\u2013benefit", "rooftop\u2013pool\u2013benefits", "rooftop\u2014pool\u2014benefit", "rooftop pool benefit for team", "rooftop pool benefits for team", "rooftop pool benefit for the team", "rooftop pool benefits for the team", "including rooftop pool benefit", "including rooftop pool benefits", "includes a rooftop pool benefit", "includes the rooftop pool benefit", "including a rooftop pool benefit", "including the rooftop pool benefit", "your rooftop pool benefit", "rooftop pool benefit packages", "rooftop pool benefit plans", "rooftop pool benefits packages", "rooftop pool benefits plans", "rooftop pool benefit for everyone", "rooftop pool benefits for everyone", "rooftop pool benefit for members", "rooftop pool benefit for workers", "rooftop\u2014pool\u2014benefits", "rooftop pool benefit for team members", "rooftop pool benefits for team members", "rooftop pool benefit for colleagues", "rooftop pool benefits for colleagues", "rooftop pool benefit for teammates", "rooftop pool benefits for teammates", "rooftop pool benefits for workers", "rooftop pool benefit for all workers", "rooftop pool benefit for personnel", "rooftop pool benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rooftop pool benefit.").must).toEqual(onlySql);
  expect(post("rooftop  pool benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
