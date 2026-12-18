import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, remote, ";

test("a job type ruled out after its name does not become the posting job type", () => {
  expect(parsePosting(`${base}part-time is not an option, full-time`).jobType).toBe("full_time");
  expect(parsePosting(`${base}contract work is not available, full-time`).jobType).toBe("full_time");
  expect(parsePosting(`${base}internships are not offered, full-time`).jobType).toBe("full_time");
  expect(parsePosting(`${base}full-time work is unavailable, part-time`).jobType).toBe("part_time");
});

test("a stated job type still reads as stated", () => {
  expect(parsePosting(`${base}part-time`).jobType).toBe("part_time");
  expect(parsePosting(`${base}contract`).jobType).toBe("contract");
  expect(parsePosting(`${base}internship`).jobType).toBe("internship");
  expect(parsePosting(base).jobType).toBeUndefined();
});
