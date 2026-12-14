import { describe, expect, test } from "vitest";
import { timezoneLabel } from "../src/copy.ts";

describe("network-timezone-label-prototype", () => {
  test("network-timezone-label-prototype", () => {
    expect(timezoneLabel("constructor")).toBe("local time");
    expect(timezoneLabel("toString")).toBe("local time");
    expect(timezoneLabel("nyc")).toBe("New York time");
  });
});
