import { describe, expect, it } from "vitest";
import { resolveTimeZone } from "../src/quiet-hours.ts";

describe("resolveTimeZone city display names", () => {
  it("reads a launch city by its display name as well as its id", () => {
    expect(resolveTimeZone(undefined, "New York")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "New York City")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "San Francisco")).toBe("America/Los_Angeles");
    expect(resolveTimeZone(undefined, "Los Angeles")).toBe("America/Los_Angeles");
    expect(resolveTimeZone(undefined, "  new   york ")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "nyc")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "Chicago")).toBe("America/Chicago");
  });
  it("still fails closed for a city it does not know", () => {
    expect(resolveTimeZone(undefined, "Springfield")).toBeNull();
    expect(resolveTimeZone(" Foo/Bar ", "San Francisco")).toBe("America/Los_Angeles");
  });
});
