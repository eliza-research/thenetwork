import { describe, expect, test } from "vitest";
import { resolveTimeZone } from "../src/quiet-hours.ts";
describe("resolveTimeZone city display name", () => {
  test("a launch city stated by name resolves to its zone", () => {
    expect(resolveTimeZone(undefined, "New York")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "San Francisco")).toBe("America/Los_Angeles");
    expect(resolveTimeZone(undefined, "Los Angeles")).toBe("America/Los_Angeles");
    expect(resolveTimeZone("Foo/Bar", "new-york")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "los_angeles")).toBe("America/Los_Angeles");
  });
  test("city ids and unknown cities are unchanged", () => {
    expect(resolveTimeZone(undefined, "nyc")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "chicago")).toBe("America/Chicago");
    expect(resolveTimeZone(undefined, "Boston")).toBeNull();
    expect(resolveTimeZone("America/Chicago", "New York")).toBe("America/Chicago");
  });
});
