import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-storygraph-bookwyrm-handles", () => {
  test("core-guard-storygraph-bookwyrm-handles", () => {
    expect(findContactKinds("my storygraph is samlee_nyc")).toContain("handle"); expect(findContactKinds("my bookwyrm is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("storygraph is for books")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
