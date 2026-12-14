import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("the first stated timezone is the posting timezone", () => {
  expect(parsePosting("hiring a data analyst, remote, Pacific time preferred, Eastern team, $70k-$90k").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("hiring a data analyst, remote, central time role, eastern candidates welcome, $70k-$90k").timezone).toBe("America/Chicago");
  expect(parsePosting("hiring a data analyst, remote, PT hours, ET team, $70k-$90k").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("hiring a data analyst, remote, pt hours, $70k-$90k").timezone).toBeUndefined();
  expect(parsePosting("hiring a data analyst, remote, Ct hours, $70k-$90k").timezone).toBeUndefined();
  expect(parsePosting("hiring a data analyst, remote, et, $70k-$90k").timezone).toBeUndefined();
});

test("a single stated timezone is unchanged", () => {
  expect(parsePosting("hiring a data analyst, remote, Eastern time, $70k-$90k").timezone).toBe("America/New_York");
  expect(parsePosting("hiring a data analyst, remote, Pacific time, $70k-$90k").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("hiring a data analyst, remote, UTC, $70k-$90k").timezone).toBe("UTC");
});

test("a place name is not a posting timezone", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid near Central Park").timezone).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, onsite in Mountain View").timezone).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Central time").timezone).toBe("America/Chicago");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Central America hours").timezone).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Central Asia hours").timezone).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Eastern Europe hours").timezone).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Pacific island team").timezone).toBeUndefined();
});
