import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-bereal-vsco-pinterest-handles", () => {
  test("core-guard-bereal-vsco-pinterest-handles", () => {
    expect(findContactKinds("my bereal is samlee_nyc")).toContain("handle"); expect(findContactKinds("my vsco is samlee_nyc")).toContain("handle"); expect(findContactKinds("my pinterest is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
