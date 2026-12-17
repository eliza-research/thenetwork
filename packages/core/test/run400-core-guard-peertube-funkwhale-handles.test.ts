import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-peertube-funkwhale-handles", () => {
  test("core-guard-peertube-funkwhale-handles", () => {
    expect(findContactKinds("my peertube is samlee_nyc")).toContain("handle"); expect(findContactKinds("my funkwhale is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("peertube is for books")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
