import { expect, test } from "vitest";
import { isPostingCommand, parsePosting, readPostingText } from "../src/jobs.ts";

test("a Sr. or Jr. title keeps the role after the abbreviation", () => {
  expect(parsePosting("We're hiring a Sr. data analyst, $90k-$120k, remote")).toMatchObject({ title: "sr data analyst", seniority: 3 });
  expect(parsePosting("We're hiring a Jr. data analyst, $90k-$120k, remote")).toMatchObject({ title: "jr data analyst", seniority: 1 });
  expect(isPostingCommand("Hiring a Sr. data analyst, $90k-$120k, remote")).toBe(true);
});

test("the bare title answer reads back the whole Sr. title and controls are unchanged", () => {
  const draft = { payMin: 90, payMax: 120, mode: "remote", asked: "title" } as const;
  const read = readPostingText("Sr. data analyst", { postings: [], newId: "job-1", storedPosting: () => undefined, draft });
  expect(read?.draft?.title).toBe("sr data analyst");
  expect(read?.text).toContain("Sr data analyst, 1 opening");
  expect(parsePosting("We're hiring a senior data analyst, $90k-$120k, remote").title).toBe("senior data analyst");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").title).toBe("data analyst");
});
