import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a job title or position label reads the title it labels", () => {
  expect(parsePosting("Job title: data analyst, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("Position: data analyst, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("Open position: data analyst, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("Title: data analyst, $90k-$120k, remote").title).toBe("data analyst");
});

test("existing title forms are unchanged and a mode is not a title", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("Hiring: data analyst, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("Role: data analyst, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("Position: remote, $90k-$120k").title).toBeUndefined();
});

test("a combined position title label reads the title it labels", () => {
  expect(parsePosting("Position title: data analyst, $90k-$120k, remote").title).toBe("data analyst");
});
