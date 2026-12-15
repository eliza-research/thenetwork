import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a work mode that is not permitted does not become the posting mode", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote work is not permitted, hybrid in Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid work is not permitted, onsite in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote is forbidden, hybrid in Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote work is prohibited, hybrid in Brooklyn").mode).toBe("hybrid");
});

test("a stated work mode still reads as stated", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote work is permitted").mode).toBe("remote");
});
