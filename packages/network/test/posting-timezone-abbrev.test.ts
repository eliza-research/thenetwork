import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a bare ET, CT, MT, or PT reads as the timezone it states", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, ET").timezone).toBe("America/New_York");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, CT").timezone).toBe("America/Chicago");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, MT").timezone).toBe("America/Denver");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, PT").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("Remote role, working hours ET.").timezone).toBe("America/New_York");
  expect(parsePosting("Remote role, PT hours.").timezone).toBe("America/Los_Angeles");
});

test("an abbreviation that is not a timezone stays unread", () => {
  expect(parsePosting("We're hiring a PT, $90k-$120k, remote").timezone).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, et").timezone).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, EST").timezone).toBe("America/New_York");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").timezone).toBeUndefined();
});
