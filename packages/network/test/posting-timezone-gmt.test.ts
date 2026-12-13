import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting timezone GMT", () => {
  test("reads GMT as the UTC zone it names", () => {
    expect(parsePosting("Remote role, working hours GMT.").timezone).toBe("UTC");
    expect(parsePosting("Remote role, working hours GMT+0.").timezone).toBe("UTC");
    expect(parsePosting("Remote role, working hours GMT+00:00.").timezone).toBe("UTC");
  });

  test("a nonzero GMT offset is not UTC, and controls are unchanged", () => {
    expect(parsePosting("Remote role, working hours GMT+2.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, working hours GMT-5.").timezone).toBeUndefined();
    expect(parsePosting("Remote role, working hours UTC.").timezone).toBe("UTC");
    expect(parsePosting("Remote role, working hours in Central Time.").timezone).toBe("America/Chicago");
  });
});
