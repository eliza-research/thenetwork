import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-behance-dribbble-artstation-handles", () => {
  test("core-guard-behance-dribbble-artstation-handles", () => {
    expect(findContactKinds("my behance is samlee_nyc")).toContain("handle"); expect(findContactKinds("my dribbble is samlee_nyc")).toContain("handle"); expect(findContactKinds("my artstation is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("behance is a portfolio site")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
