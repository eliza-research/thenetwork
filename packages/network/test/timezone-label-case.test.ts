import { describe, expect, it } from "vitest";
import { timezoneLabel } from "../src/copy.ts";

describe("timezoneLabel case and padding", () => {
  it("reads a cased or padded IANA zone as the zone it names", () => {
    expect(timezoneLabel("utc")).toBe("UTC");
    expect(timezoneLabel("etc/utc")).toBe("UTC");
    expect(timezoneLabel("america/new_york")).toBe("New York time");
    expect(timezoneLabel(" America/Chicago ")).toBe("Central time");
    expect(timezoneLabel("AMERICA/PHOENIX")).toBe("Arizona time");
  });
  it("controls: canonical spellings and unknowns keep their labels", () => {
    expect(timezoneLabel("UTC")).toBe("UTC");
    expect(timezoneLabel("nyc")).toBe("New York time");
    expect(timezoneLabel("atlantis")).toBe("local time");
    expect(timezoneLabel()).toBe("local time");
  });
});
