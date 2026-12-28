import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("the first stated job type is the posting job type", () => {
  expect(parsePosting("hiring a data analyst, part-time role that could become full-time, $70k-$90k, remote").jobType).toBe("part_time");
  expect(parsePosting("hiring a data analyst, contract role, full-time after conversion, $70k-$90k, remote").jobType).toBe("contract");
  expect(parsePosting("hiring a data analyst intern, internship with full-time conversion, $70k-$90k, remote").jobType).toBe("internship");
});

test("the first advertised type wins after excluding refusals, colleagues and benefits", () => {
  expect(parsePosting("Hiring a freelance editor, full-time after conversion").jobType).toBe("contract");
  for (const detail of ["not freelance", "managing freelancers", "temporary housing"]) {
    expect(parsePosting(`Hiring an editor, ${detail}, part-time now, full-time later`).jobType, detail).toBe("part_time");
  }
});

test("a single stated job type is unchanged", () => {
  expect(parsePosting("hiring a data analyst, full-time role, part-time possible later, $70k-$90k, remote").jobType).toBe("full_time");
  expect(parsePosting("hiring a data analyst, part-time, $70k-$90k, remote").jobType).toBe("part_time");
  expect(parsePosting("hiring a data analyst intern, $70k-$90k, remote").jobType).toBe("internship");
});
