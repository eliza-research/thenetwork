import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-buildbase-origin-multiline", () => {
  test("harness-buildbase-origin-multiline", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("currentRemote.stdout.trim().split");
    expect(source).toContain(".includes(at.remote)");
    expect(source).toContain('"get-url"');
  });
});
