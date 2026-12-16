import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-runkeeper-komoot-handles", () => {
  test("core-guard-runkeeper-komoot-handles", () => {
    expect(findContactKinds("my runkeeper is samlee_nyc")).toContain("handle"); expect(findContactKinds("my komoot is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("runkeeper is for runs")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
