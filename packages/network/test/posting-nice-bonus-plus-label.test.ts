import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = (s: string) => `We're hiring a data analyst, full-time, $90k-$120k, remote, ${s}`;

test("a bonus/plus skill label is read as nice-to-have", () => {
  expect(parsePosting(base("bonus: SQL")).nice).toEqual(["sql"]);
  expect(parsePosting(base("a plus: SQL")).nice).toEqual(["sql"]);
  expect(parsePosting(base("plus: SQL, Python")).nice).toEqual(["sql", "python"]);
});

test("the existing labels, a money bonus, and a must-have are unchanged", () => {
  expect(parsePosting(base("nice to have: SQL")).nice).toEqual(["sql"]);
  expect(parsePosting(base("preferred: SQL")).nice).toEqual(["sql"]);
  expect(parsePosting(base("bonus: $10k")).nice).toBeUndefined();
  expect(parsePosting(base("signing bonus: $10k")).nice).toBeUndefined();
  expect(parsePosting(base("must have: SQL")).must).toEqual([{ skill: "sql", level: 2 }]);
});
