import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Alert.tsx", import.meta.url), "utf8");

describe("ui-alert-error-success-variant", () => {
  test("ui-alert-error-success-variant", () => {
    expect(source).toContain("normalizedVariant");
    expect(source).toContain("Alert");
  });
});
