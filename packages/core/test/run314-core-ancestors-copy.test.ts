import { describe, expect, test } from "vitest";
import { ancestorsOf } from "../src/tags/relations.ts";

describe("core-ancestors-copy", () => {
  test("core-ancestors-copy", () => {
    const first = ancestorsOf("interest:bouldering") as { tagId: string }[];
    expect(first.length).toBeGreaterThan(0);
    first.length = 0;
    expect(ancestorsOf("interest:bouldering").length).toBeGreaterThan(0);
  });
});
