import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-untappd-vivino-handles", () => {
  test("core-guard-untappd-vivino-handles", () => {
    expect(findContactKinds("my untappd is samlee_nyc")).toContain("handle"); expect(findContactKinds("my vivino is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("untappd is for beer")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
