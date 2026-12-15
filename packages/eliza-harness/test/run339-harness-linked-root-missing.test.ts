import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-linked-root-missing", () => {
  test("harness-linked-root-missing", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("checkout root ${at.root} does not exist");
    expect(source).toContain("function linked");
  });
});
