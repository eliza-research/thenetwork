import { describe, expect, test } from "vitest";
import { meanInterval } from "../src/paired.ts";

describe("sim-meaninterval-blank-unit", () => {
  test("sim-meaninterval-blank-unit", () => {
    { expect(meanInterval([1, 2, 3], "  ")).toContain("per seed"); expect(meanInterval([1, 2, 3], "  ")).toContain("n 3 seeds"); }
    { expect(meanInterval([1, 2, 3])).toContain("per seed"); expect(meanInterval([1, 2], "run")).toContain("per run"); }
  });
});
