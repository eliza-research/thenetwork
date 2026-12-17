import { describe, expect, it } from "vitest";
import { timezoneLabel } from "../src/copy.ts";

describe("timezoneLabel UTC", () => {
  it("labels UTC as UTC", () => {
    expect(timezoneLabel("UTC")).toBe("UTC");
    expect(timezoneLabel("Etc/UTC")).toBe("UTC");
  });
  it("controls: city ids and unknowns keep their labels", () => {
    expect(timezoneLabel("nyc")).toBe("New York time");
    expect(timezoneLabel("atlantis")).toBe("local time");
    expect(timezoneLabel()).toBe("local time");
  });
});
