import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, remote, ";

test("a willing or open to sponsor statement reads as sponsors", () => {
  expect(parsePosting(base + "willing to sponsor").sponsors).toBe(true);
  expect(parsePosting(base + "willing to sponsor visas").sponsors).toBe(true);
  expect(parsePosting(base + "open to sponsoring candidates").sponsors).toBe(true);
  expect(parsePosting(base + "happy to sponsor").sponsors).toBe(true);
  expect(parsePosting(base + "able to sponsor visas").sponsors).toBe(true);
  expect(parsePosting(base + "able to sponsor").sponsors).toBe(true);
});

test("the negated form reads as no sponsors and controls are unchanged", () => {
  expect(parsePosting(base + "not willing to sponsor").sponsors).toBe(false);
  expect(parsePosting(base + "never willing to sponsor").sponsors).toBe(false);
  expect(parsePosting(base + "not open to sponsoring").sponsors).toBe(false);
  expect(parsePosting(base + "not able to sponsor visas").sponsors).toBe(false);
  expect(parsePosting(base + "no longer able to sponsor visas").sponsors).toBe(false);
  expect(parsePosting(base + "not currently able to sponsor visas").sponsors).toBe(false);
  expect(parsePosting(base + "not currently willing to sponsor").sponsors).toBe(false);
  expect(parsePosting(base + "we will not be able to sponsor visas").sponsors).toBe(false);
  expect(parsePosting(base + "we won't be able to sponsor").sponsors).toBe(false);
  expect(parsePosting(base + "we wouldn't be willing to sponsor").sponsors).toBe(false);
  expect(parsePosting(base + "we are not going to be able to sponsor").sponsors).toBe(false);
  expect(parsePosting(base + "can sponsor visas").sponsors).toBe(true);
  expect(parsePosting(base + "unable to sponsor visas").sponsors).toBe(false);
  expect(parsePosting(base + "sponsorship available").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").sponsors).toBeUndefined();
});
