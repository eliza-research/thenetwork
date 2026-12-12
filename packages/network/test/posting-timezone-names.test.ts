import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting timezone names", () => {
  test("does not read a non-US zone name as a US zone", () => {
    expect(parsePosting("Remote role, working hours in Central European Time.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, working hours in Eastern European Time.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, working hours in Central African Time.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, working hours UTC+2.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, working hours in Central-European Time.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, Australian Eastern Standard Time.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, Australian Central Daylight Time or Pacific Time.").timezone).toBe("America/Los_Angeles");
    expect(parsePosting("Remote role, working hours UTC +02:00.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, working hours UTC−03:30.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, working hours UTC+00:00.").timezone).toBe("UTC");
    expect(parsePosting("Remote role, working hours in Central Time.").timezone).toBe("America/Chicago");
    expect(parsePosting("Remote role, working hours in UTC.").timezone).toBe("UTC");
  });
});
