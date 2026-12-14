import { describe, expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";

describe("ui-progress-invalid", () => {
  test("ui-progress-invalid", () => {
    expect(JSON.stringify(Progress({ value: Number.NaN }))).not.toContain("NaN"); expect(JSON.stringify(Progress({ value: 50, max: 0 }))).toContain("scaleX(0.5)"); expect(JSON.stringify(Progress({ value: 50, max: Number.NaN }))).toContain("scaleX(0.5)");
    expect(JSON.stringify(Progress({ value: 25, max: 50 }))).toContain("scaleX(0.5)"); expect(JSON.stringify(Progress({ value: 150 }))).toContain("scaleX(1)");
  });
});
