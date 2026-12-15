import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-mustrun-credential-redact", () => {
  test("harness-mustrun-credential-redact", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("$1***@");
    expect(source).toContain("mustRun");
    expect(source).toContain("join(\"\\n\").replace");
  });
});
