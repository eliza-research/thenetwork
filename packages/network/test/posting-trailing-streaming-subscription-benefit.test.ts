import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["streaming subscription benefit", "streaming subscription benefit program", "streaming subscription provided benefit", "streaming subscription allowance benefit", "streaming subscription stipend benefit", "streaming subscription coverage benefit", "streaming subscription benefit provided", "employee streaming subscription benefit", "streaming subscription benefits", "streaming subscription benefit included", "streaming subscription benefit package", "includes streaming subscription benefit", "free streaming subscription benefit", "streaming subscription benefit-program", "streaming-subscription benefit-program", "streaming subscription benefit plan", "streaming subscription benefit offered", "streaming subscription benefits program", "streaming subscription-benefit", "streaming-subscription benefit", "streaming-subscription-benefit", "streaming subscription-benefit program", "streaming subscription benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee streaming subscription benefits", "streaming subscription benefits included", "streaming-subscription benefits", "streaming subscription benefits plan", "streaming subscription benefits offered", "includes streaming subscription benefits", "free streaming subscription benefits", "a streaming subscription benefit", "the streaming subscription benefit", "(streaming subscription benefit)", "streaming subscription benefit?", "streaming subscription benefit:", "streaming\u2013subscription benefit", "a streaming subscription benefits", "the streaming subscription benefits", "streaming subscription benefit available", "our streaming subscription benefit", "with streaming subscription benefit", "streaming subscription\u2013benefit", "streaming subscription benefit for staff", "streaming\u2014subscription benefit", "streaming subscription\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("streaming subscription benefit.").must).toEqual(onlySql);
  expect(post("streaming  subscription benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
