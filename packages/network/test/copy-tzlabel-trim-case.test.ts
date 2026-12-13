import { describe, expect, test } from "vitest";
import { timezoneLabel } from "../src/copy.ts";

describe("timezoneLabel trim/case", () => {
  test("padded and lower-case IANA zones read like the canonical zone", () => {
    expect(timezoneLabel("America/New_York")).toBe("New York time");
    expect(timezoneLabel(" america/new_york ")).toBe("New York time");
    expect(timezoneLabel("AMERICA/LOS_ANGELES")).toBe("Pacific time");
    expect(timezoneLabel("nyc")).toBe("New York time");
  });
  test("blank and unknown still fall back to local time", () => {
    expect(timezoneLabel("  ")).toBe("local time");
    expect(timezoneLabel(undefined)).toBe("local time");
    expect(timezoneLabel("Europe/London")).toBe("local time");
  });
});
