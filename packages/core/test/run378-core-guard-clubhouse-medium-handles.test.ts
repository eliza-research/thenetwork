import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-clubhouse-medium-handles", () => {
  test("core-guard-clubhouse-medium-handles", () => {
    expect(findContactKinds("my clubhouse is samlee_nyc")).toContain("handle"); expect(findContactKinds("my medium is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("medium is a size")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
