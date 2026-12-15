import { describe, expect, test } from "vitest";
import { timezoneLabel } from "../src/copy.ts";

describe("net-timezone-label-padded", () => {
  test("net-timezone-label-padded", () => {
    expect(timezoneLabel(" NYC ")).toBe("New York time");
    expect(timezoneLabel("america/new_york")).toBe("New York time");
    expect(timezoneLabel("nyc")).toBe("New York time");
    expect(timezoneLabel("nowhere")).toBe("local time");
  });
});
