import { describe, expect, test } from "vitest";
import { timezoneLabel } from "../src/copy.ts";

describe("copy-timezone-prototype", () => {
  test("copy-timezone-prototype", () => {
    expect(timezoneLabel("toString")).toBe("local time");
    expect(timezoneLabel("nyc")).toBe("New York time");
  });
});
