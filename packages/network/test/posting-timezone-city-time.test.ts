import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const tail = ", $90k-$120k, remote, ";

test("a city named with time reads as that city's timezone", () => {
  expect(parsePosting("We're hiring a data analyst" + tail + "New York time").timezone).toBe("America/New_York");
  expect(parsePosting("We're hiring a data analyst" + tail + "Chicago time").timezone).toBe("America/Chicago");
  expect(parsePosting("We're hiring a data analyst" + tail + "Denver time").timezone).toBe("America/Denver");
  expect(parsePosting("We're hiring a data analyst" + tail + "Los Angeles time").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("We're hiring a data analyst" + tail + "9am New York time").timezone).toBe("America/New_York");
});

test("existing timezone forms are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst" + tail + "Eastern time").timezone).toBe("America/New_York");
  expect(parsePosting("We're hiring a data analyst" + tail + "Pacific time").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("We're hiring a data analyst" + tail + "ET").timezone).toBe("America/New_York");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").timezone).toBeUndefined();
});

test("a negated city time is not read as that city's timezone", () => {
  expect(parsePosting("We're hiring a data analyst" + tail + "not New York time").timezone).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst" + tail + "Pacific time, not New York time").timezone).toBe("America/Los_Angeles");
});
