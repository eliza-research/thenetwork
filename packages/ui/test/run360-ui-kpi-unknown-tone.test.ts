import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/console/Kpi.tsx", import.meta.url), "utf8");

describe("ui-kpi-unknown-tone", () => {
  test("ui-kpi-unknown-tone", () => {
    expect(source).toContain("rawTone in valueTone");
    expect(source).toContain("deltaTone[");
  });
});
