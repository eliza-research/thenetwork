import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a timezone refused after it is named is not the posting timezone", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Eastern Time is not an option, Pacific Time").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Central Time is not an option, Mountain Time").timezone).toBe("America/Denver");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, EST is not an option, PST").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Eastern hours are not possible, Pacific hours").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, ET hours won't work, PT hours").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not Eastern Time, Pacific Time").timezone).toBe("America/Los_Angeles");
});

test("a stated timezone is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Eastern Time").timezone).toBe("America/New_York");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Pacific Time").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, working hours in UTC").timezone).toBe("UTC");
});
