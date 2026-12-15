import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-remote-multiline-url", () => {
  test("harness-remote-multiline-url", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("split(/\\r?\\n/)[0]");
    expect(source).toContain("get-url");
    expect(source).toContain("remote\", \"set-url\"");
  });
});
