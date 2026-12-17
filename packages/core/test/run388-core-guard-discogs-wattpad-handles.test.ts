import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-discogs-wattpad-handles", () => {
  test("core-guard-discogs-wattpad-handles", () => {
    expect(findContactKinds("my discogs is samlee_nyc")).toContain("handle"); expect(findContactKinds("my wattpad is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("discogs is for records")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
