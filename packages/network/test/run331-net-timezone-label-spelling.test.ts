import { describe, expect, test } from "vitest";
import { timezoneLabel } from "../src/copy.ts";

describe("net-timezone-label-spelling", () => {
  test("net-timezone-label-spelling", () => {
    expect(timezoneLabel(" NYC ")).toBe("New York time"); expect(timezoneLabel("america/new_york")).toBe("New York time");
    expect(timezoneLabel("sf")).toBe("San Francisco time"); expect(timezoneLabel("atlantis")).toBe("local time");
  });
});
