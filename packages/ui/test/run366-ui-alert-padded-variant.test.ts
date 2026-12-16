import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Alert.tsx", import.meta.url), "utf8");

describe("ui-alert-padded-variant", () => {
  test("ui-alert-padded-variant", () => {
    expect(source).toContain("shownVariant");
    expect(source).toContain("Alert");
  });
});
