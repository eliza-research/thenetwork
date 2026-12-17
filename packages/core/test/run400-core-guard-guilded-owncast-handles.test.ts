import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-guilded-owncast-handles", () => {
  test("core-guard-guilded-owncast-handles", () => {
    expect(findContactKinds("my guilded is samlee_nyc")).toContain("handle"); expect(findContactKinds("my owncast is samlee_nyc")).toContain("handle");
    expect(findContactKinds("my instagram is samlee_nyc")).toContain("handle"); expect(findContactKinds("guilded is for books")).not.toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]);
  });
});
