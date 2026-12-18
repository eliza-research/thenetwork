import { describe, expect, it } from "vitest";
import { resolveTimeZone } from "../src/quiet-hours.ts";

describe("resolveTimeZone padded zone", () => {
  it("keeps a valid zone stated with surrounding whitespace", () => {
    expect(resolveTimeZone(" America/New_York ")).toBe("America/New_York");
    expect(resolveTimeZone("America/Chicago")).toBe("America/Chicago");
  });
  it("still falls back for an invalid zone", () => {
    expect(resolveTimeZone(" Foo/Bar ")).toBeNull();
    expect(resolveTimeZone(" Foo/Bar ", "nyc")).toBe("America/New_York");
  });
});
