import { describe, expect, test } from "vitest";
import { LorenzCurve } from "../src/components/console/LorenzCurve.tsx";

describe("ui-lorenz-blank-label", () => {
  test("ui-lorenz-blank-label", () => {
    expect(JSON.stringify(LorenzCurve({ points: [0.2, 0.5], label: "  " }))).toContain("Lorenz curve of proposal exposure");
    expect(JSON.stringify(LorenzCurve({ points: [0.2, 0.5], label: "Exposure" }))).toContain("Exposure");
  });
});
